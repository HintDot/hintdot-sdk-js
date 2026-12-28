import { FeedbackRules } from "./feedback"
import type { Clock, KeyValueStore, Log, RandomSource } from "./host"
import { uuidTime, uuidV7 } from "./ids"

/** A run of stored batches read for sending, oldest first. */
export interface QueuedBatch {
  /** The storage keys the lines come from, oldest first. */
  keys: string[]
  /** The readable event lines, in the order they were queued. Never empty. */
  lines: string[]
}

/** What {@link EventQueue.split} did with a batch the server found too large. */
export type SplitOutcome =
  /** The batch's one stored batch was replaced with its two halves. */
  | "split"
  /** The batch spans several stored batches: send fewer at a time. */
  | "fewer"
  /** The batch holds one event and cannot be split. It was left as it is. */
  | "single"
  /** A half could not be written. The batch was left as it is. */
  | "failed"

/**
 * The events waiting to be sent, kept in the browser's storage so that a closed tab, a reload and days
 * offline lose nothing.
 *
 * {@link append} buffers in memory. {@link persist} writes the buffer as stored batches of at most
 * {@link EventQueue.maxEventsPerBatch} events, each under `<prefix>q.<UUID v7>`, so keys sort by age. Several
 * tabs of one game write their own batches into the same storage, and one sender at a time sends the oldest
 * ones, several together up to the server's batch limit. A stored batch is sent as often as needed with the
 * same lines: the server drops repeats by `event_id`.
 *
 * The storage is capped in characters ({@link EventQueue.defaultMaxChars}): it is the game's too. Over the
 * cap the oldest batches lose their events first, all but the essential ones ({@link isEssential}). Batches
 * older than {@link EventQueue.maxAgeMs} are dropped. Nothing is written before the first event. Never throws.
 */
export class EventQueue {
  /** Events per request: the most the server accepts in one batch. */
  static readonly maxEventsPerBatch = 100

  /** The cap of the stored queue, in UTF-16 characters (about 2 MB of the browser's storage). */
  static readonly defaultMaxChars = 1_000_000

  /** The most events kept in memory while the storage refuses them. Ordinary events past it are dropped. */
  static readonly maxBuffered = 1000

  /** Batches older than this are dropped: the server rejects events older than 31 days. */
  static readonly maxAgeMs = 30 * 24 * 3600 * 1000

  private readonly prefix: string
  private pending: string[] = []
  private refusedWarned = false

  constructor(
    private readonly store: KeyValueStore,
    storePrefix: string,
    private readonly clock: Clock,
    private readonly log: Log,
    private readonly random: RandomSource,
    private readonly maxChars: number = EventQueue.defaultMaxChars,
  ) {
    this.prefix = `${storePrefix}q.`
  }

  /**
   * True for the events the size cap never drops: retention and session length are built from them, and a player's
   * message is what the player chose to send.
   */
  static isEssential(name: string | null | undefined): boolean {
    return name === "session_start" || name === "session_end" || name === FeedbackRules.eventName
  }

  /** Buffers one event line. It reaches the storage at the next {@link persist}, or now with a full batch. */
  append(json: string): void {
    this.pending.push(json)
    if (this.pending.length >= EventQueue.maxEventsPerBatch) this.persist()
  }

  /**
   * Writes the buffered lines to the storage as batches of their own. When the storage is full the oldest
   * stored batches make room first. Lines the storage still refuses stay buffered, at most
   * {@link EventQueue.maxBuffered}, essential ones always.
   */
  persist(): void {
    while (this.pending.length > 0) {
      const lines = this.pending.slice(0, EventQueue.maxEventsPerBatch)
      const text = lines.join("\n")
      const essentialOnly = lines.every(isEssentialLine)
      if (!essentialOnly) this.makeRoom(text.length)
      if (!this.write(text)) {
        if (!essentialOnly) this.makeRoom(this.maxChars)
        if (!this.write(text)) {
          this.refuse()
          return
        }
      }
      this.pending = this.pending.slice(lines.length)
      this.refusedWarned = false
    }
  }

  /**
   * The oldest stored batches, together at most `maxLines` events, whole batches only and at least one.
   * Batches past {@link EventQueue.maxAgeMs} and batches with no readable line are deleted on the way. Null
   * when none waits.
   */
  oldest(maxLines: number = EventQueue.maxEventsPerBatch): QueuedBatch | null {
    const now = this.clock.now()
    const keys: string[] = []
    const lines: string[] = []
    for (const key of this.sortedKeys()) {
      const made = uuidTime(key.slice(this.prefix.length))
      if (made !== null && now - made > EventQueue.maxAgeMs) {
        this.log.warn(`Dropped queued events older than ${EventQueue.maxAgeMs / 86_400_000} days.`)
        this.store.remove(key)
        continue
      }
      const batch = this.read(key)
      if (batch === null) continue
      if (batch.length === 0) {
        this.store.remove(key)
        continue
      }
      if (keys.length > 0 && lines.length + batch.length > maxLines) break
      keys.push(key)
      lines.push(...batch)
      if (lines.length >= maxLines) break
    }
    return keys.length > 0 ? { keys, lines } : null
  }

  /**
   * The newest stored events, in time order, that fit together with a comma each in `maxBytes` of UTF-8: what a
   * closing page hands the browser, its session's end among them. Nothing is deleted, so whole batches are not
   * needed. An event too large is passed over for older ones. At most `maxLines` events are looked at.
   */
  newest(maxLines: number, maxBytes: number): string[] {
    const picked: string[] = []
    let looked = 0
    let left = maxBytes
    for (const key of this.sortedKeys().reverse()) {
      const batch = this.read(key)
      if (!batch) continue
      for (let i = batch.length - 1; i >= 0 && looked < maxLines; i--, looked++) {
        const size = utf8Length(batch[i]!) + 1
        if (size > left) continue
        picked.push(batch[i]!)
        left -= size
      }
      if (looked >= maxLines) break
    }
    return picked.reverse()
  }

  /** Deletes a sent or rejected batch. Keys already gone are ignored. */
  delete(batch: QueuedBatch): void {
    for (const key of batch.keys) this.store.remove(key)
  }

  /** Answers a batch the server found too large: see {@link SplitOutcome}. */
  split(batch: QueuedBatch): SplitOutcome {
    if (batch.keys.length > 1) return "fewer"
    if (batch.lines.length < 2) return "single"
    const key = batch.keys[0]!
    const half = Math.floor(batch.lines.length / 2)
    /* Both halves are written before the original goes: a failure in between leaves the original the one copy. */
    if (!this.store.set(`${key}-a`, batch.lines.slice(0, half).join("\n"))) return "failed"
    if (!this.store.set(`${key}-b`, batch.lines.slice(half).join("\n"))) {
      this.store.remove(`${key}-a`)
      return "failed"
    }
    this.store.remove(key)
    return "split"
  }

  /** Deletes every queued event, buffered or stored, every tab's: the player said no. */
  clear(): void {
    this.pending = []
    for (const key of this.store.keys(this.prefix)) this.store.remove(key)
  }

  /**
   * Deletes every queued event as {@link clear} does, then queues again, in their order, the lines `keep` accepts:
   * first those of `older` (lines already taken out of the queue, older than all it holds, as a refused batch), then
   * every tab's stored batches, then this tab's buffer.
   */
  clearKeeping(keep: (line: string) => boolean, older: readonly string[]): void {
    const kept = older.filter(keep)
    for (const key of this.sortedKeys()) kept.push(...(this.read(key) ?? []).filter(keep))
    kept.push(...this.pending.filter(keep))
    this.clear()
    for (const line of kept) this.append(line)
  }

  /** True when a stored batch waits to be sent. */
  hasStored(): boolean {
    return this.store.keys(this.prefix).length > 0
  }

  /** The number of events waiting, buffered ones included. Reads the storage. */
  count(): number {
    let count = this.pending.length
    for (const key of this.store.keys(this.prefix)) count += this.read(key)?.length ?? 0
    return count
  }

  private sortedKeys(): string[] {
    return this.store.keys(this.prefix).sort()
  }

  /* The batch's readable lines. Null when it is gone (another tab sent it). Unreadable lines are skipped. */
  private read(key: string): string[] | null {
    const text = this.store.get(key)
    if (text === null) return null
    const lines: string[] = []
    let torn = 0
    for (const line of text.split("\n")) {
      if (!line) continue
      if (isObject(line)) lines.push(line)
      else torn++
    }
    if (torn > 0) this.log.warn(`Skipped ${torn} unreadable queued event(s).`)
    return lines
  }

  /*
   * A new batch's name: a UUID v7 a millisecond after the newest stored batch at the earliest. Two UUIDs of one
   * millisecond sort at random, so a burst of batches would no longer sort by age.
   */
  private write(text: string): boolean {
    let time = this.clock.now()
    const keys = this.sortedKeys()
    const newest = keys.length > 0 ? uuidTime(keys[keys.length - 1]!.slice(this.prefix.length)) : null
    if (newest !== null && newest >= time) time = newest + 1
    return this.store.set(this.prefix + uuidV7(time, this.random), text)
  }

  /*
   * Drops the ordinary events of the oldest batches until `size` more characters fit, keeping their essential
   * lines in place. Stops when only essential lines are left.
   */
  private makeRoom(size: number): void {
    let total = this.storedChars()
    for (const key of this.sortedKeys()) {
      if (total + size <= this.maxChars) return
      const text = this.store.get(key)
      if (text === null) continue
      const lines = text.split("\n").filter(Boolean)
      const kept = lines.filter(isEssentialLine)
      if (kept.length === lines.length) continue
      const dropped = lines.length - kept.length
      if (kept.length === 0) {
        this.store.remove(key)
        total -= text.length
      } else {
        const keptText = kept.join("\n")
        if (!this.store.set(key, keptText)) {
          continue
        }
        total -= text.length - keptText.length
      }
      this.log.warn(`The event queue is full: dropped ${dropped} of its oldest event(s), kept their session starts and ends.`)
    }
  }

  private storedChars(): number {
    let total = 0
    for (const key of this.store.keys(this.prefix)) total += this.store.get(key)?.length ?? 0
    return total
  }

  private refuse(): void {
    if (!this.refusedWarned) {
      this.refusedWarned = true
      this.log.warn("The browser's storage refused queued events: they are kept in memory until it takes them.")
    }
    if (this.pending.length > EventQueue.maxBuffered) {
      const essential = this.pending.filter(isEssentialLine)
      const ordinary = this.pending.filter((line) => !isEssentialLine(line))
      this.pending = [...essential, ...ordinary.slice(-Math.max(0, EventQueue.maxBuffered - essential.length))]
      /* Order by time again: the server reads client_timestamp, the order only helps a reader of the queue. */
      this.pending.sort((a, b) => lineTime(a) - lineTime(b))
    }
  }
}

function isObject(line: string): boolean {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === "object" && value !== null && !Array.isArray(value)
  } catch {
    return false
  }
}

function isEssentialLine(line: string): boolean {
  try {
    const event = JSON.parse(line) as { name?: unknown }
    return EventQueue.isEssential(typeof event.name === "string" ? event.name : null)
  } catch {
    return false
  }
}

function lineTime(line: string): number {
  try {
    const event = JSON.parse(line) as { client_timestamp?: unknown }
    return typeof event.client_timestamp === "string" ? Date.parse(event.client_timestamp) || 0 : 0
  } catch {
    return 0
  }
}

/** The length of `text` in UTF-8, what a request body weighs. */
export function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      /* A surrogate pair is one character of 4 bytes. */
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}
