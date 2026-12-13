/**
 * What the engine-free core needs from its surroundings. The browser layer passes the page's, tests pass
 * fakes. All times are milliseconds since the Unix epoch, UTC.
 */

/** The device clock. */
export interface Clock {
  /** The current device time, milliseconds since the epoch, UTC. */
  now(): number
}

/** Where the SDK reports what it drops or refuses and, with `verboseLog`, what it does. Never throws. */
export interface Log {
  /** Something the developer should fix: an invalid event, a rejected key. */
  warn(message: string): void
  /** What the SDK did: an event queued, a batch sent. Called only while `verboseLog` is on. */
  info(message: string): void
}

/** The outcome of one request. */
export interface HttpResult {
  /** The HTTP status. 0 for a network failure, a blocked request or a timeout. */
  status: number
  /** The server's `Retry-After` in milliseconds. Undefined when absent. */
  retryAfterMs?: number
  /** The answer's body as text. Undefined when there was none. */
  body?: string
}

/** Sends one request. Resolves with status 0 instead of rejecting. */
export interface Transport {
  /** Posts `body` (JSON) to `url`. */
  post(url: string, body: string): Promise<HttpResult>
  /**
   * Hands `body` to the browser to send after the page is gone, without an answer (`sendBeacon`). True when
   * the browser took it. Absent where there is no such thing.
   */
  beacon?(url: string, body: string): boolean
  /**
   * The bytes a beacon may carry now. A browser lets beacons and the `keepalive` requests in flight carry 64 KB
   * together. Absent: {@link BEACON_BYTES}.
   */
  beaconRoom?(): number
  /** False where this browser has no beacon, so a refusal is not the browser's answer. Absent: it has one. */
  canBeacon?(): boolean
}

/** What a beacon may carry when the transport does not say: the browser's 64 KB, less a margin. */
export const BEACON_BYTES = 60 * 1024

/**
 * A string store that survives a reload, `localStorage` in the browser. Every key the SDK uses starts with
 * its own prefix, and other tabs of the same game may read and write it at the same time.
 */
export interface KeyValueStore {
  /** The value of `key`, or null when there is none or it cannot be read. */
  get(key: string): string | null
  /** Writes `value`. False when it could not be written (the quota is full, storage is off). */
  set(key: string, value: string): boolean
  /** Deletes `key`. A missing key is ignored. */
  remove(key: string): void
  /** Every key that starts with `prefix`, in no particular order. */
  keys(prefix: string): string[]
}

/** A random number source: a float in [0, 1). */
export type RandomSource = () => number

/** A log that drops everything. */
export const nullLog: Log = {
  warn() {},
  info() {},
}

/** The real clock. */
export const systemClock: Clock = {
  now: () => Date.now(),
}
