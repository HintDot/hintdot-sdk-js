import { describe, expect, it } from "vitest"
import { ScreenshotMarkup } from "../../src/core/screenshotMarkup"

const WIDTH = 20
const HEIGHT = 10

/* A grey picture with an alpha below opaque, so a painted pixel is told apart by its colour and alpha. */
function grey(): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(WIDTH * HEIGHT * 4)
  for (let i = 0; i < pixels.length; i += 4) pixels.set([100, 100, 100, 200], i)
  return pixels
}

function markup(): ScreenshotMarkup {
  return ScreenshotMarkup.create(grey(), WIDTH, HEIGHT)!
}

function painted(m: ScreenshotMarkup, column: number, row: number): boolean {
  const i = (row * m.width + column) * 4
  return m.pixels[i] === 255 && m.pixels[i + 1] === 0 && m.pixels[i + 2] === 0
}

function paintedCount(m: ScreenshotMarkup): number {
  let count = 0
  for (let row = 0; row < m.height; row++) for (let column = 0; column < m.width; column++) if (painted(m, column, row)) count++
  return count
}

describe("screenshot markup", () => {
  /* Scenario P19. */
  it("a pen stroke paints its path and nothing farther", () => {
    const m = markup()
    /* Along row 5's centres, 3 pixels thick: rows 4 to 6 from column 1 to 13. The round ends reach 1.5 past the ends. */
    m.startLine(2.5, 5.5, 3, 255, 0, 0)
    m.continueLine(12.5, 5.5)

    for (let column = 1; column <= 13; column++) {
      expect(painted(m, column, 4) && painted(m, column, 5) && painted(m, column, 6), `column ${column}`).toBe(true)
    }
    expect(painted(m, 2, 3), "farther than half the thickness above").toBe(false)
    expect(painted(m, 2, 7), "farther than half the thickness below").toBe(false)
    expect(painted(m, 0, 5) || painted(m, 14, 5), "past the round ends").toBe(false)
    expect(paintedCount(m)).toBe(13 * 3)
    expect(m.markCount).toBe(1)
  })

  /* Scenario P19. */
  it("a tap paints a dot", () => {
    const m = markup()
    m.startLine(5.5, 5.5, 1, 255, 0, 0)
    expect(painted(m, 5, 5)).toBe(true)
    expect(paintedCount(m), "the thinnest pen is 1.5 pixels: the centre's pixel only").toBe(1)
  })

  /* Scenario P19. */
  it("marks past the edge are cut", () => {
    const m = markup()
    m.startLine(-50, 5.5, 3, 255, 0, 0)
    m.continueLine(1e30, 5.5)
    m.addBox(-5, -5, 2, 2, 255, 0, 0)
    m.addBox(100, 100, 200, 200, 255, 0, 0)
    m.startLine(Number.NaN, 1, 3, 255, 0, 0)

    expect(painted(m, 0, 5) && painted(m, WIDTH - 1, 5), "the stroke reaches both edges").toBe(true)
    expect(painted(m, 0, 0) && painted(m, 1, 1), "the box's part inside the picture").toBe(true)
    expect(m.markCount, "a stroke at a point that is no number is ignored").toBe(3)
  })

  /* Scenario P19. */
  it("a box covers every pixel it touches", () => {
    const m = markup()
    /* Corners in any order. It touches columns 3 to 6 and rows 2 to 4, even where only in part. */
    m.addBox(6.2, 4.1, 3.9, 2.8, 255, 0, 0)
    expect(paintedCount(m)).toBe(4 * 3)
    expect(painted(m, 3, 2) && painted(m, 6, 4)).toBe(true)
    expect(painted(m, 7, 4) || painted(m, 3, 5)).toBe(false)
  })

  /* Scenario P19. */
  it("marks are opaque", () => {
    const m = markup()
    m.addBox(0, 0, 2, 2, 255, 0, 0)
    m.startLine(10.5, 5.5, 2, 255, 0, 0)
    expect(m.pixels[3], "a box's alpha").toBe(255)
    expect(m.pixels[(5 * WIDTH + 10) * 4 + 3], "a stroke's alpha").toBe(255)
  })

  /* Scenario P20. */
  it("undo restores the picture byte for byte", () => {
    const m = markup()
    m.addBox(1, 1, 4, 4, 255, 0, 0)
    const afterBox = Uint8ClampedArray.from(m.pixels)

    m.startLine(2.5, 2.5, 4, 0, 0, 0)
    m.continueLine(15.5, 8.5)
    expect(m.undo()).toBe(true)
    expect(m.pixels, "the stroke is gone, the box under it is back whole").toEqual(afterBox)
    m.continueLine(18.5, 1.5)
    expect(m.pixels, "undo ended the stroke: nothing to extend").toEqual(afterBox)

    expect(m.undo()).toBe(true)
    expect(m.pixels).toEqual(grey())
    expect(m.undo(), "nothing left to undo").toBe(false)
  })

  /* Scenario P20. */
  it("clear restores the original", () => {
    const original = grey()
    const m = ScreenshotMarkup.create(original, WIDTH, HEIGHT)!
    m.addBox(0, 0, WIDTH, HEIGHT, 255, 0, 0)
    m.startLine(1, 1, 3, 0, 0, 0)
    m.clear()

    expect(m.pixels).toEqual(grey())
    expect(m.markCount).toBe(0)
    expect(original, "the buffer it was made from is never changed").toEqual(grey())
  })

  /* Scenario P20. */
  it("a mismatched buffer is refused", () => {
    expect(ScreenshotMarkup.create(null, WIDTH, HEIGHT)).toBeNull()
    expect(ScreenshotMarkup.create(new Uint8ClampedArray(WIDTH * HEIGHT * 4 - 1), WIDTH, HEIGHT)).toBeNull()
    expect(ScreenshotMarkup.create(new Uint8ClampedArray(0), 0, 0)).toBeNull()
    expect(ScreenshotMarkup.create(new Uint8ClampedArray(16), -2, -2)).toBeNull()
  })

  /* Scenario P21. */
  it("a point on screen maps to the picture's pixels", () => {
    /* A 1280 x 720 picture shown at 2560 x 1440 from (100, 50). */
    const flipped = ScreenshotMarkup.toImage(100 + 1280, 50 + 360, 100, 50, 2560, 1440, 1280, 720, true)!
    expect(flipped.x).toBeCloseTo(640)
    expect(flipped.y, "a quarter down the screen is three quarters up the rows").toBeCloseTo(540)

    const page = ScreenshotMarkup.toImage(100 + 1280, 50 + 360, 100, 50, 2560, 1440, 1280, 720)!
    expect(page.y, "in a page both run down: a quarter down is a quarter down").toBeCloseTo(180)
    expect(ScreenshotMarkup.toImage(100, 50, 100, 50, 2560, 1440, 1280, 720), "the top edge is row 0").toEqual({ x: 0, y: 0 })

    expect(ScreenshotMarkup.toImageLength(12, 2560, 1280), "12 pixels on a picture shown twice its size are 6 of its pixels").toBeCloseTo(6)
  })

  /* Scenario P21. */
  it("a point outside the picture maps to none", () => {
    expect(ScreenshotMarkup.toImage(99, 60, 100, 50, 200, 100, 1280, 720)).toBeNull()
    expect(ScreenshotMarkup.toImage(150, 151, 100, 50, 200, 100, 1280, 720)).toBeNull()
    expect(ScreenshotMarkup.toImage(150, 60, 100, 50, 0, 100, 1280, 720), "a picture shown at no size").toBeNull()
    expect(ScreenshotMarkup.toImageLength(12, 0, 1280)).toBe(0)
  })
})
