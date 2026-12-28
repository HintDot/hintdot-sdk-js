/** The long side of a feedback screenshot in pixels, by its setting. A smaller picture is kept as it is. */
export const SCREENSHOT_SIZES = {
  /** About 480p. */
  small: 854,
  /** About 720p, the default: enough to show the place and the problem. */
  medium: 1280,
  /** About 1080p. */
  large: 1920,
} as const

/** A feedback screenshot's size setting: {@link SCREENSHOT_SIZES}. */
export type HintDotScreenshotSize = keyof typeof SCREENSHOT_SIZES

/** What a screenshot can be taken from: the game's canvas, a picture the engine made, a video. */
export type ScreenshotSource = HTMLCanvasElement | HTMLImageElement | HTMLVideoElement | ImageBitmap

/** `width` by `height` scaled down so its long side is at most `longSide`, never up. */
export function scaledSize(width: number, height: number, longSide: number): { width: number; height: number } {
  const scale = Math.min(1, longSide / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** The largest canvas shown on the page, the game's in most games. Null when there is none. */
export function largestCanvas(): HTMLCanvasElement | null {
  let best: HTMLCanvasElement | null = null
  let bestArea = 0
  for (const canvas of Array.from(document.querySelectorAll("canvas"))) {
    const box = canvas.getBoundingClientRect()
    const area = box.width * box.height
    if (area > bestArea) {
      best = canvas
      bestArea = area
    }
  }
  return best
}

/**
 * The picture of `source` on a new canvas, scaled so its long side is at most `longSide`. Where the source is a page
 * element its CSS background is painted first, since the player saw it through the game's transparent pixels and a
 * JPEG has no transparency. Throws when the source has no size or cannot be drawn.
 */
export function capture(source: ScreenshotSource, longSide: number): HTMLCanvasElement {
  const { width, height } = sourceSize(source)
  if (!(width > 0) || !(height > 0)) throw new Error("it has no size yet")
  const size = scaledSize(width, height, longSide)
  const canvas = document.createElement("canvas")
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext("2d")
  if (!context) throw new Error("the browser gave no 2D canvas")
  context.fillStyle = backgroundOf(source)
  context.fillRect(0, 0, size.width, size.height)
  context.drawImage(source, 0, 0, size.width, size.height)
  return canvas
}

/**
 * `canvas` as JPEG bytes at `quality` (1 to 100), synchronously, so a send right after carries it. Throws when the
 * canvas holds pictures of another site (the browser forbids reading it) or the browser makes no JPEG.
 */
export function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Uint8Array {
  const url = canvas.toDataURL("image/jpeg", Math.min(100, Math.max(1, quality)) / 100)
  const head = "data:image/jpeg;base64,"
  if (!url.startsWith(head)) throw new Error("the browser made no JPEG")
  const text = atob(url.slice(head.length))
  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)
  return bytes
}

function sourceSize(source: ScreenshotSource): { width: number; height: number } {
  if (typeof HTMLImageElement === "function" && source instanceof HTMLImageElement) {
    return { width: source.naturalWidth, height: source.naturalHeight }
  }
  if (typeof HTMLVideoElement === "function" && source instanceof HTMLVideoElement) {
    return { width: source.videoWidth, height: source.videoHeight }
  }
  return { width: source.width, height: source.height }
}

/* The element's own background colour where it has one, else black, as a JPEG shows transparent pixels. */
function backgroundOf(source: ScreenshotSource): string {
  try {
    if (typeof Element === "function" && source instanceof Element) {
      const colour = getComputedStyle(source).backgroundColor
      if (colour && colour !== "transparent" && !/^rgba\(.*,\s*0\)$/.test(colour)) return colour
    }
  } catch {
    /* No styles to read: black, as the browser would paint it. */
  }
  return "#000"
}
