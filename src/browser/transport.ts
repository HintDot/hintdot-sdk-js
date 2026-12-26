import type { HttpResult, Transport } from "../core/host"

/** A request without an answer in this time counts as failed (status 0). */
export const TIMEOUT_MS = 30_000

/** A save file's upload may take this long: 50 MB over a slow link, as the service allows. */
export const FILE_TIMEOUT_MS = 300_000

/*
 * A browser lets the requests a page starts with `keepalive` (those that outlive the page) and its beacons carry
 * 64 KB of body together, not each. A request over what is left fails at once, so the SDK keeps a margin and sends a larger
 * body without `keepalive`: it then dies with the page, and the queue sends it on the next visit.
 */
const KEEPALIVE_BUDGET = 60 * 1024
let keepaliveBytes = 0

/**
 * Sends with `fetch`, a batch as `text/plain` so the browser needs no CORS preflight, and with `keepalive`
 * while the bodies on the wire stay under the browser's limit. A screenshot or a save goes with its type and its key
 * in a header, after a preflight. Resolves with status 0 for a network failure,
 * a blocker, a timeout or a missing `fetch`. Never rejects.
 */
export const fetchTransport: Transport = {
  async post(url: string, body: string): Promise<HttpResult> {
    if (typeof fetch !== "function") return { status: 0 }
    const size = byteLength(body)
    const keepalive = keepaliveBytes + size <= KEEPALIVE_BUDGET
    if (keepalive) keepaliveBytes += size
    const abort = typeof AbortController === "function" ? new AbortController() : null
    const timer = abort ? setTimeout(() => abort.abort(), TIMEOUT_MS) : null
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body,
        keepalive,
        credentials: "omit",
        referrerPolicy: "strict-origin",
        signal: abort?.signal,
      })
      const text = await response.text().catch(() => undefined)
      const result: HttpResult = { status: response.status }
      const retryAfter = retryAfterMs(response.headers.get("Retry-After"))
      if (retryAfter !== undefined) result.retryAfterMs = retryAfter
      if (text) result.body = text
      return result
    } catch {
      return { status: 0 }
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (keepalive) keepaliveBytes -= size
    }
  },

  /*
   * A screenshot or a save is too large for keepalive's 64 KB, so it dies with the page: it waits in the file store,
   * and the next load sends it. A save may be 50 MB, so it gets minutes, as the service does.
   */
  async postFile(url: string, apiKey: string, contentType: string, headers: Record<string, string> | null,
    body: Uint8Array): Promise<HttpResult> {
    if (typeof fetch !== "function") return { status: 0 }
    const abort = typeof AbortController === "function" ? new AbortController() : null
    const timer = abort ? setTimeout(() => abort.abort(), contentType === "image/jpeg" ? TIMEOUT_MS : FILE_TIMEOUT_MS) : null
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "Content-Type": contentType, "X-Api-Key": apiKey },
        body: new Blob([body as BlobPart], { type: contentType }),
        credentials: "omit",
        referrerPolicy: "strict-origin",
        signal: abort?.signal,
      })
      const text = await response.text().catch(() => undefined)
      const result: HttpResult = { status: response.status }
      if (text) result.body = text
      const retryAfter = retryAfterMs(response.headers.get("Retry-After"))
      if (retryAfter !== undefined) result.retryAfterMs = retryAfter
      return result
    } catch {
      return { status: 0 }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  },

  /* The browser's 64 KB for beacons and keepalive requests, less a margin and what this page has in flight. */
  beaconRoom(): number {
    return KEEPALIVE_BUDGET - keepaliveBytes
  },

  canBeacon(): boolean {
    return typeof navigator === "object" && typeof navigator.sendBeacon === "function"
  },

  /* text/plain keeps the beacon a simple request: no CORS preflight, which a closing page could not wait for. */
  beacon(url: string, body: string): boolean {
    try {
      if (typeof navigator !== "object" || typeof navigator.sendBeacon !== "function") return false
      return navigator.sendBeacon(url, new Blob([body], { type: "text/plain" }))
    } catch {
      return false
    }
  },
}

/** A `Retry-After` value in milliseconds: seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(value: string | null, now: number = Date.now()): number | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

function byteLength(text: string): number {
  return typeof TextEncoder === "function" ? new TextEncoder().encode(text).length : text.length * 3
}
