/**
 * The player's save, as the game's save provider hands it to the SDK when the player opens the feedback form
 * (`setFeedbackSaveProvider`): its content, a name and when it was written. The developer loads it to play from where
 * the player was. A browser game keeps its save as text (`localStorage`) or bytes (IndexedDB): both are taken.
 */
export interface HintDotSave {
  /** The name the developer sees and downloads it under, as `slot1.json`. Absent or empty: `save`. */
  name?: string | null
  /** The save's content: a string (sent as UTF-8), an `ArrayBuffer` or a `Uint8Array`. Copied when captured. */
  data: string | ArrayBuffer | Uint8Array
  /** When the game wrote it: milliseconds since the epoch or a `Date`. Absent: the moment it is captured. */
  savedAt?: number | Date | null
}

/**
 * Gives the player's save, or null when there is none now. A promise is for a save read from IndexedDB or one the game
 * needs seconds or minutes to make: the message never waits for it, the save follows once it is there, while the page
 * lives. `signal` is aborted when nobody needs the save any more, so the game may stop making it. Undefined in a browser
 * without `AbortController`.
 */
export type HintDotSaveProvider =
  (signal?: AbortSignal) => HintDotSave | null | undefined | Promise<HintDotSave | null | undefined>

/** The rules of a save's name. How large a save may be is the server's to say. */
export const SaveRules = {
  /** As the server's file name column. */
  maxNameLength: 100,
} as const

/** A save captured and compressed, ready to be attached to a message. */
export interface CapturedSave {
  /** The gzip of the save's content. */
  gzip: Uint8Array
  name: string
  /** Milliseconds since the epoch, UTC. */
  savedAt: number
}

/**
 * The name the server takes: no folder, no control character, at most {@link SaveRules.maxNameLength} characters and
 * never inside a surrogate pair. Absent or blank gives `save`.
 */
export function cleanSaveName(name: unknown): string {
  const text = typeof name === "string" ? name.trim() : ""
  if (!text) return "save"
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f/\\]/g, "_")
  if (clean.length <= SaveRules.maxNameLength) return clean
  const end = /[\ud800-\udbff]/.test(clean[SaveRules.maxNameLength - 1]!) ? SaveRules.maxNameLength - 1 : SaveRules.maxNameLength
  return clean.slice(0, end)
}

/** The save's content as a copy of its bytes, or null when it is none of the types taken. */
export function saveBytes(data: unknown): Uint8Array | null {
  if (typeof data === "string") return new TextEncoder().encode(data)
  if (data instanceof Uint8Array) return data.slice()
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
  return null
}

/** When the save was written, milliseconds since the epoch: the provider's time, else `now`. */
export function savedAtOf(savedAt: unknown, now: number): number {
  if (savedAt instanceof Date && !Number.isNaN(savedAt.getTime())) return savedAt.getTime()
  if (typeof savedAt === "number" && Number.isFinite(savedAt)) return savedAt
  return now
}
