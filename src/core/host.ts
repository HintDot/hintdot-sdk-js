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
   * Posts a file to `url`, the key in the `X-Api-Key` header: a feedback message's screenshot or save file. The
   * header makes it a request the browser checks first (CORS preflight), which the service answers.
   *
   * @param contentType the body's type, as `image/jpeg`
   * @param headers     further headers, null for none. Their values are ASCII
   */
  postFile(url: string, apiKey: string, contentType: string, headers: Record<string, string> | null,
    body: Uint8Array): Promise<HttpResult>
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

/**
 * A feedback message's file kept for its upload: a screenshot's JPEG or a save's gzip, and whether its message was
 * stored by the server. A save also keeps its name and when it was written.
 */
export interface StoredFile {
  bytes: Uint8Array
  ready: boolean
  /** A save's name; absent for a screenshot. */
  name?: string
  /** When a save was written, milliseconds since the epoch, UTC; absent for a screenshot. */
  savedAt?: number
}

/**
 * Where the files of feedback messages wait for their upload across page loads, IndexedDB in the browser:
 * `localStorage` holds only text and its few megabytes are shared with the game's own saves. Keyed by the message's
 * event id (a save by `save:` and the id), and shared by the game's tabs. Never rejects: a failure resolves as nothing
 * written or nothing found.
 */
export interface FileStore {
  /** Writes `file` under `id`. False when it could not be written (the quota is full, storage is off). */
  put(id: string, file: StoredFile): Promise<boolean>
  /** The file under `id`, or null when there is none or it cannot be read. */
  get(id: string): Promise<StoredFile | null>
  /** Deletes `id`. A missing one is ignored. */
  remove(id: string): Promise<void>
  /** Every id kept, in no particular order. */
  ids(): Promise<string[]>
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
