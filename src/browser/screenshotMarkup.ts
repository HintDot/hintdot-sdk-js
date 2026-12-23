import { ScreenshotMarkup } from "../core/screenshotMarkup"

/** The pen's colour when the game gives none: a red that stands out on most games. */
export const DEFAULT_PEN_COLOR = "#ff3b30"
/** A box's colour when the game gives none. */
export const DEFAULT_BOX_COLOR = "#000000"

/**
 * The player's marks on a feedback screenshot: pen strokes and boxes that hide a part of the picture, with Undo. The
 * game draws the editor in its own page: it shows {@link canvas} (sized by CSS as it likes), feeds the pointer to
 * these methods and, on Done, passes this markup to `HintDot.setFeedbackScreenshot`. Every mark is opaque, so
 * nothing under a box shows through.
 *
 * Points are in the picture's pixels, (0, 0) at its top left: {@link toPicture} maps a pointer event's `clientX` and
 * `clientY` to them. Each call repaints {@link canvas} at once.
 *
 * ```js
 * const markup = HintDot.HintDotScreenshotMarkup.create(preview)
 * editor.append(markup.canvas)
 * markup.canvas.onpointerdown = (e) => {
 *   const at = markup.toPicture(e.clientX, e.clientY)
 *   if (at) markup.startLine(at.x, at.y, markup.toPictureLength(4))
 * }
 * ```
 */
export class HintDotScreenshotMarkup {
  /** The picture with its marks, owned by this markup: show it, and pass the markup on Done. */
  readonly canvas: HTMLCanvasElement
  private readonly context: CanvasRenderingContext2D
  private readonly image: ImageData

  private constructor(private readonly markup: ScreenshotMarkup, canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) {
    this.canvas = canvas
    this.context = context
    /* Shares the markup's pixels: a repaint copies nothing. */
    this.image = new ImageData(markup.pixels as Uint8ClampedArray<ArrayBuffer>, markup.width, markup.height)
  }

  /**
   * A markup over a copy of `picture`, such as the preview `HintDot.captureFeedbackScreenshot` returned, or null
   * with a console warning when the picture is missing, has no size or cannot be read (it holds pictures of another
   * site). The picture itself is not changed.
   */
  static create(picture: HTMLCanvasElement | HTMLImageElement | null | undefined): HintDotScreenshotMarkup | null {
    try {
      const width = picture instanceof HTMLImageElement ? picture.naturalWidth : picture?.width ?? 0
      const height = picture instanceof HTMLImageElement ? picture.naturalHeight : picture?.height ?? 0
      if (!picture || width <= 0 || height <= 0) {
        warn("A feedback screenshot to mark up is missing or has no size: nothing to draw on.")
        return null
      }
      const canvas = document.createElement("canvas")
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext("2d")
      if (!context) throw new Error("the browser gave no 2D canvas")
      context.drawImage(picture, 0, 0)
      const markup = ScreenshotMarkup.create(context.getImageData(0, 0, width, height).data, width, height)
      if (!markup) throw new Error("its pixels do not match its size")
      return new HintDotScreenshotMarkup(markup, canvas, context)
    } catch (e) {
      warn(`A feedback screenshot to mark up could not be read: nothing to draw on (${String(e)}).`)
      return null
    }
  }

  /** The picture's width in pixels. */
  get width(): number {
    return this.markup.width
  }

  /** The picture's height in pixels. */
  get height(): number {
    return this.markup.height
  }

  /** The number of strokes and boxes on the picture. 0 means it is the original. */
  get markCount(): number {
    return this.markup.markCount
  }

  /**
   * Starts a pen stroke at a point and paints a dot there. `thickness` is the pen's width in the picture's pixels, at
   * least 1.5: {@link toPictureLength} turns a width on screen into it. `color` is `#rrggbb` or `#rgb`, painted opaque.
   */
  startLine(x: number, y: number, thickness: number, color: string = DEFAULT_PEN_COLOR): void {
    const [red, green, blue] = rgb(color, DEFAULT_PEN_COLOR)
    this.markup.startLine(x, y, thickness, red, green, blue)
    this.repaint()
  }

  /** Extends the stroke {@link startLine} began to a point. Ignored without one. */
  continueLine(x: number, y: number): void {
    this.markup.continueLine(x, y)
    this.repaint()
  }

  /**
   * Paints an opaque box between two opposite corners, covering every pixel it touches, even in part. Ends the pen
   * stroke. `color` is `#rrggbb` or `#rgb`.
   */
  addBox(x0: number, y0: number, x1: number, y1: number, color: string = DEFAULT_BOX_COLOR): void {
    const [red, green, blue] = rgb(color, DEFAULT_BOX_COLOR)
    this.markup.addBox(x0, y0, x1, y1, red, green, blue)
    this.repaint()
  }

  /** Removes the last stroke or box. False when there was none. */
  undo(): boolean {
    const undone = this.markup.undo()
    if (undone) this.repaint()
    return undone
  }

  /** Removes every mark. */
  clear(): void {
    this.markup.clear()
    this.repaint()
  }

  /**
   * Maps a point in the page's viewport (a pointer event's `clientX`, `clientY`) to the picture's pixels, by where
   * {@link canvas} is shown now. Null when the point is outside it. Assumes the canvas fills its box, as it does unless
   * its CSS sets `object-fit`.
   */
  toPicture(clientX: number, clientY: number): { x: number; y: number } | null {
    const box = this.canvas.getBoundingClientRect()
    return ScreenshotMarkup.toImage(clientX, clientY, box.left, box.top, box.width, box.height, this.width, this.height)
  }

  /**
   * A length in CSS pixels (a pen's width on screen) in the picture's pixels, by the width {@link canvas} is shown at
   * now, so a stroke looks the same at any size. 0 while the canvas is not shown.
   */
  toPictureLength(cssPixels: number): number {
    return ScreenshotMarkup.toImageLength(cssPixels, this.canvas.getBoundingClientRect().width, this.width)
  }

  private repaint(): void {
    this.context.putImageData(this.image, 0, 0)
  }
}

/* `#rrggbb` or `#rgb` as red, green and blue, `fallback`'s for anything else. */
function rgb(color: string, fallback: string): [number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(typeof color === "string" ? color.trim() : "")?.[1]
  if (!hex) return rgb(fallback, DEFAULT_PEN_COLOR)
  const full = hex.length === 3 ? hex.replace(/./g, (c) => c + c) : hex
  return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)]
}

function warn(message: string): void {
  if (typeof console === "object") console.warn(`[HintDot] ${message}`)
}
