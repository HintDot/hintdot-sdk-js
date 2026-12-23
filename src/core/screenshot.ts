/**
 * The server's rules for a message's screenshot, checked on the device so a picture the server would refuse is
 * never uploaded and the developer sees why in the console.
 */
export const ScreenshotRules = {
  /** The largest picture the server takes, in bytes. */
  maxBytes: 1024 * 1024,
  /** The longest side the server takes, in pixels. */
  maxSide: 4096,
} as const

/**
 * Why the server would refuse `jpeg`, or null when it would take it: not a JPEG, over
 * {@link ScreenshotRules.maxBytes}, or a side over {@link ScreenshotRules.maxSide}. Reads only the header.
 */
export function screenshotProblem(jpeg: Uint8Array | null | undefined): string | null {
  const notJpeg = "A feedback screenshot is not a JPEG: it is not sent."
  if (!jpeg || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) return notJpeg
  if (jpeg.length > ScreenshotRules.maxBytes) {
    return `A feedback screenshot is larger than ${ScreenshotRules.maxBytes / 1024} KB: it is not sent.`
  }
  const size = jpegSize(jpeg)
  if (!size) return notJpeg
  if (size.width > ScreenshotRules.maxSide || size.height > ScreenshotRules.maxSide) {
    return `A feedback screenshot is larger than ${ScreenshotRules.maxSide} pixels on a side: it is not sent.`
  }
  return null
}

/** The size a JPEG's frame header (SOF) declares. Null when the bytes hold no frame header before the image data. */
export function jpegSize(jpeg: Uint8Array): { width: number; height: number } | null {
  let i = 2
  while (i + 3 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null
    const marker = jpeg[i + 1]!
    if (marker === 0xff) {
      /* A fill byte before a marker. */
      i++
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      /* Markers without a length. */
      i += 2
      continue
    }
    /* The end, or the image data before any frame header. */
    if (marker === 0xd9 || marker === 0xda) return null
    const length = (jpeg[i + 2]! << 8) | jpeg[i + 3]!
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) {
      if (i + 8 >= jpeg.length || length < 7) return null
      const height = (jpeg[i + 5]! << 8) | jpeg[i + 6]!
      const width = (jpeg[i + 7]! << 8) | jpeg[i + 8]!
      return width > 0 && height > 0 ? { width, height } : null
    }
    if (length < 2) return null
    i += 2 + length
  }
  return null
}
