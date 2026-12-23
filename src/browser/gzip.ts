/**
 * Compresses with the browser's own `CompressionStream`, off the game's frame. Null where the browser has none
 * (before Chrome 80, Firefox 113, Safari 16.4): a save is then not captured.
 */
export function browserGzip(): ((bytes: Uint8Array) => Promise<Uint8Array>) | null {
  if (typeof CompressionStream !== "function" || typeof Blob !== "function" || typeof Response !== "function") return null
  return async (bytes) => {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }
}
