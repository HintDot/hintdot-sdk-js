/* Half the thinnest pen: a thinner diagonal line would leave gaps between pixel centres. */
const MIN_RADIUS = 0.75

interface Mark {
  box: boolean
  radius: number
  red: number
  green: number
  blue: number
  /* A stroke's points as x, y pairs, or a box's two corners. */
  points: number[]
}

/**
 * The player's marks on a feedback screenshot before it is sent: pen strokes and boxes that hide a part of the
 * picture, with Undo. Works on raw RGBA pixels, as `ImageData` holds them, so the browser layer hands it its picture
 * and shows {@link pixels} back. Every mark is opaque, so nothing under a box shows through.
 *
 * Coordinates are in the picture's pixels: `x` from 0 to {@link width}, `y` from 0 to {@link height}, where row 0 is
 * the first row in the buffer. Pixel `(i, j)` covers `[i, i + 1)` by `[j, j + 1)`. Calls with a coordinate that is
 * not a finite number are ignored.
 */
export class ScreenshotMarkup {
  /**
   * The picture with its marks, 4 bytes (red, green, blue, alpha) per pixel, row 0 first. The same array for the
   * instance's life, changed in place by every mark, {@link undo} and {@link clear}.
   */
  readonly pixels: Uint8ClampedArray
  private readonly original: Uint8ClampedArray
  private readonly marks: Mark[] = []
  /* The pen stroke continueLine extends, null after a box, an Undo or a Clear. */
  private line: Mark | null = null

  private constructor(rgba: ArrayLike<number>, readonly width: number, readonly height: number) {
    this.original = Uint8ClampedArray.from(rgba)
    this.pixels = Uint8ClampedArray.from(rgba)
  }

  /**
   * A markup over a copy of `rgba`, or null when the buffer is missing or its length is not `width * height * 4`.
   * The buffer is copied, never changed.
   */
  static create(rgba: ArrayLike<number> | null | undefined, width: number, height: number): ScreenshotMarkup | null {
    if (!rgba || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
      || width * height * 4 !== rgba.length) {
      return null
    }
    return new ScreenshotMarkup(rgba, width, height)
  }

  /** The number of strokes and boxes on the picture. 0 means it is the original. */
  get markCount(): number {
    return this.marks.length
  }

  /**
   * Starts a pen stroke at a point and paints a dot there. Every pixel whose centre lies within half of `thickness`
   * of the stroke's path is painted. `thickness` is in the picture's pixels, at least 1.5. Colours are 0 to 255.
   */
  startLine(x: number, y: number, thickness: number, red: number, green: number, blue: number): void {
    if (!finite(x) || !finite(y) || !finite(thickness)) return
    this.line = { box: false, radius: Math.max(thickness / 2, MIN_RADIUS), red, green, blue, points: [x, y] }
    this.marks.push(this.line)
    this.segment(this.line, x, y, x, y)
  }

  /** Extends the stroke {@link startLine} began to a point, painting the segment from the last point. */
  continueLine(x: number, y: number): void {
    if (!this.line || !finite(x) || !finite(y)) return
    const points = this.line.points
    const fromX = points[points.length - 2]!
    const fromY = points[points.length - 1]!
    points.push(x, y)
    this.segment(this.line, fromX, fromY, x, y)
  }

  /**
   * Paints a box between two opposite corners, in any order. It covers every pixel it touches, even in part, so a
   * name under it is gone whole. Ends the pen stroke.
   */
  addBox(x0: number, y0: number, x1: number, y1: number, red: number, green: number, blue: number): void {
    if (!finite(x0) || !finite(y0) || !finite(x1) || !finite(y1)) return
    this.line = null
    const box: Mark = { box: true, radius: 0, red, green, blue, points: [x0, y0, x1, y1] }
    this.marks.push(box)
    this.paintBox(box)
  }

  /** Removes the last stroke or box. The picture is then byte for byte as before it. False when there was none. */
  undo(): boolean {
    this.line = null
    if (this.marks.length === 0) return false
    this.marks.pop()
    this.redraw()
    return true
  }

  /** Removes every mark: {@link pixels} is the original again. */
  clear(): void {
    this.line = null
    this.marks.length = 0
    this.pixels.set(this.original)
  }

  /**
   * Maps a point on screen to the picture's pixels, given where the picture is shown. Null when the point is outside
   * the shown picture or the input is not usable. `flipY` is true when the screen's y runs the other way from the
   * picture's rows: false in a browser, where both run down.
   */
  static toImage(pointX: number, pointY: number, shownX: number, shownY: number, shownWidth: number,
    shownHeight: number, width: number, height: number, flipY = false): { x: number; y: number } | null {
    if (!finite(pointX) || !finite(pointY) || !finite(shownX) || !finite(shownY) || !(shownWidth > 0)
      || !(shownHeight > 0) || !(width > 0) || !(height > 0)) {
      return null
    }
    const u = (pointX - shownX) / shownWidth
    const v = (pointY - shownY) / shownHeight
    if (u < 0 || u > 1 || v < 0 || v > 1) return null
    return { x: u * width, y: (flipY ? 1 - v : v) * height }
  }

  /**
   * A length on screen (a pen's thickness) in the picture's pixels, given the shown picture's width, so a stroke looks
   * the same at any shown size. 0 when the input is not usable.
   */
  static toImageLength(length: number, shownWidth: number, width: number): number {
    if (!finite(length) || !(shownWidth > 0) || !(width > 0)) return 0
    return length * width / shownWidth
  }

  private redraw(): void {
    this.pixels.set(this.original)
    for (const mark of this.marks) {
      if (mark.box) {
        this.paintBox(mark)
        continue
      }
      const p = mark.points
      this.segment(mark, p[0]!, p[1]!, p[0]!, p[1]!)
      for (let i = 2; i + 1 < p.length; i += 2) this.segment(mark, p[i - 2]!, p[i - 1]!, p[i]!, p[i + 1]!)
    }
  }

  /* Paints every pixel whose centre is within the mark's radius of the segment. */
  private segment(mark: Mark, x0: number, y0: number, x1: number, y1: number): void {
    const radius = mark.radius
    const left = this.column(Math.floor(Math.min(x0, x1) - radius))
    const right = this.column(Math.ceil(Math.max(x0, x1) + radius))
    const bottom = this.row(Math.floor(Math.min(y0, y1) - radius))
    const top = this.row(Math.ceil(Math.max(y0, y1) + radius))
    const dx = x1 - x0
    const dy = y1 - y0
    const lengthSquared = dx * dx + dy * dy
    const radiusSquared = radius * radius
    for (let row = bottom; row <= top; row++) {
      const cy = row + 0.5
      for (let column = left; column <= right; column++) {
        const cx = column + 0.5
        let t = lengthSquared > 0 ? ((cx - x0) * dx + (cy - y0) * dy) / lengthSquared : 0
        t = t < 0 ? 0 : t > 1 ? 1 : t
        const ex = cx - (x0 + t * dx)
        const ey = cy - (y0 + t * dy)
        if (ex * ex + ey * ey <= radiusSquared) this.paint(column, row, mark)
      }
    }
  }

  private paintBox(box: Mark): void {
    const [ax, ay, bx, by] = box.points as [number, number, number, number]
    const minX = Math.min(ax, bx)
    const maxX = Math.max(ax, bx)
    const minY = Math.min(ay, by)
    const maxY = Math.max(ay, by)
    if (maxX < 0 || maxY < 0 || minX >= this.width || minY >= this.height) return
    const left = this.column(Math.floor(minX))
    const right = Math.max(left, this.column(Math.ceil(maxX) - 1))
    const bottom = this.row(Math.floor(minY))
    const top = Math.max(bottom, this.row(Math.ceil(maxY) - 1))
    for (let row = bottom; row <= top; row++) {
      for (let column = left; column <= right; column++) this.paint(column, row, box)
    }
  }

  private paint(column: number, row: number, mark: Mark): void {
    const i = (row * this.width + column) * 4
    this.pixels[i] = mark.red
    this.pixels[i + 1] = mark.green
    this.pixels[i + 2] = mark.blue
    this.pixels[i + 3] = 255
  }

  /* A pixel column for a coordinate, clamped to the picture. */
  private column(value: number): number {
    return Math.max(0, Math.min(this.width - 1, value))
  }

  private row(value: number): number {
    return Math.max(0, Math.min(this.height - 1, value))
  }
}

function finite(value: number): boolean {
  return typeof value === "number" && Number.isFinite(value)
}
