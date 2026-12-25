import type { Clock, FileStore, HttpResult, Log, RandomSource, Transport } from "./host"
import type { CapturedSave } from "./save"
import { backoff } from "./sendPolicy"

type Kind = "screenshot" | "save"

interface Pending {
  eventId: string
  kind: Kind
  /* The file to send; null for a save still being compressed. */
  bytes: Uint8Array | null
  /* A save's name and time. */
  name?: string
  savedAt?: number
  /* Written to the file store: deleted from it when the file goes. */
  stored: boolean
  /* Whether it should be written once its bytes are there: its message is in the stored queue. */
  persist: boolean
  /* Its message was stored by the server: it may be uploaded. */
  ready: boolean
}

/**
 * The files of feedback messages waiting to be uploaded: screenshots and saves. A file goes in a request of its own
 * once the server stored its message ({@link stored}), never before, because the server takes a file only for a
 * message it has. A message dropped or refused takes its files with it. With consent a file also waits in the file
 * store, so a page closed or offline sends it at the next load. Without consent it lives in memory only and is lost
 * with the page. At most {@link AttachmentUploads.maxScreenshots} screenshots and {@link AttachmentUploads.maxSaves}
 * save wait: a further one drops the oldest of its kind. A save may still be compressing when its message is sent: it
 * waits for that.
 *
 * The store is asynchronous: every change runs after the ones before it, so a file added and then stored or cleared
 * is never seen out of order. The game's tabs share the store: a tab loads what the others left, and the tab that sent
 * another's message uploads its files. Two tabs may then upload one file, and the server's 409 ends the second.
 */
export class AttachmentUploads {
  /** The most screenshots that wait. */
  static readonly maxScreenshots = 3
  /** The most saves that wait: each may be 50 MB. */
  static readonly maxSaves = 1

  private readonly pending: Pending[] = []
  private work: Promise<void> = Promise.resolve()
  /* Pictures and saves go in lanes of their own: a 50 MB save failing or on the wire never holds a picture. */
  private readonly lanes: Record<Kind, Lane> = { screenshot: newLane(), save: newLane() }
  private stopped = false

  constructor(
    private readonly endpoint: string,
    private readonly apiKey: string,
    private readonly transport: Transport,
    private readonly store: FileStore | null,
    private readonly clock: Clock,
    private readonly isOnline: () => boolean,
    private readonly log: Log,
    private readonly random: RandomSource,
    private readonly info: (message: string) => void,
  ) {}

  /** How many screenshots wait in this page, in memory and in the store. */
  get screenshotCount(): number {
    return this.pending.filter((p) => p.kind === "screenshot").length
  }

  /** How many saves wait in this page. */
  get saveCount(): number {
    return this.pending.filter((p) => p.kind === "save").length
  }

  /** Resolves once every change asked for so far is done. */
  idle(): Promise<void> {
    return this.work
  }

  /** Picks up the files earlier pages and the game's other tabs left in the store, oldest first. */
  load(): Promise<void> {
    return this.run(async () => {
      if (!this.store) return
      /* Event ids are UUIDv7: by id is by time. */
      for (const key of (await this.store.ids()).sort()) {
        if (!this.has(key)) await this.take(this.store, key)
      }
      this.pending.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))
      for (const kind of ["screenshot", "save"] as const) {
        while (this.pending.filter((p) => p.kind === kind).length > most(kind)) {
          await this.forget(this.pending.find((p) => p.kind === kind)!)
        }
      }
    })
  }

  /**
   * Keeps the picture of the message `eventId` until the message is stored. `persist` writes it to the store too,
   * for a message in the stored queue. A picture that cannot be written waits in memory.
   */
  addScreenshot(eventId: string, jpeg: Uint8Array, persist: boolean): void {
    void this.run(async () => {
      await this.makeRoom("screenshot")
      const item: Pending = { eventId, kind: "screenshot", bytes: jpeg, stored: false, persist, ready: false }
      this.pending.push(item)
      await this.write(item)
    })
  }

  /**
   * Keeps the save of the message `eventId` until the message is stored. `save` resolves once it is compressed, with
   * null when the capture failed: the save is then dropped. `persist` writes it to the store once compressed.
   */
  addSave(eventId: string, save: Promise<CapturedSave | null>, persist: boolean): void {
    const item: Pending = { eventId, kind: "save", bytes: null, stored: false, persist, ready: false }
    void this.run(async () => {
      await this.makeRoom("save")
      this.pending.push(item)
    })
    void save.then((captured) => this.run(async () => {
      if (!this.pending.includes(item)) return
      if (!captured) {
        await this.forget(item)
        return
      }
      item.bytes = captured.gzip
      item.name = captured.name
      item.savedAt = captured.savedAt
      await this.write(item)
    }), () => undefined)
  }

  /**
   * A batch the server stored: its messages' files may go, those of the messages it refused are dropped. The files of
   * another tab's message are taken from the store: only the tab that sent the batch hears its answer.
   */
  stored(lines: readonly string[], refused: ReadonlySet<number>): void {
    void this.run(async () => {
      await this.takeOthers(lines)
      for (const item of [...this.pending]) {
        if (item.ready) continue
        const index = indexOf(lines, item.eventId)
        if (index < 0) continue
        if (refused.has(index)) {
          this.log.warn(`The server refused a feedback message: its ${noun(item.kind)} is not sent.`)
          await this.forget(item)
          continue
        }
        item.ready = true
        /* Not written: still ready in this page. A next load that finds it waiting drops it with the oldest. */
        if (item.stored) await this.write(item)
      }
    })
  }

  /** A batch dropped unsent: its messages will never be stored, so their files go too. */
  dropped(lines: readonly string[]): void {
    void this.run(async () => {
      await this.takeOthers(lines)
      for (const item of [...this.pending]) {
        if (!item.ready && indexOf(lines, item.eventId) >= 0) await this.forget(item)
      }
    })
  }

  /**
   * Drops every waiting file, in memory and in the store, the other tabs' included, as the queue is cleared: a "no",
   * an opt-out. An upload already on the wire still ends.
   */
  clear(): void {
    this.clearExcept(null)
  }

  /**
   * As {@link clear}, keeping the files of the messages `kept` names by event id (null keeps none): the app's data
   * was deleted on the server, and these messages are queued again.
   */
  clearExcept(kept: ReadonlySet<string> | null): void {
    void this.run(async () => {
      for (const item of [...this.pending]) {
        if (!kept?.has(item.eventId)) await this.forget(item)
      }
      if (!this.store) return
      for (const key of await this.store.ids()) {
        if (!kept?.has(partsOf(key).eventId)) await this.store.remove(key)
      }
    })
  }

  /**
   * Uploads the oldest picture and the oldest save whose messages are stored, one request of each kind at a time,
   * each when its kind's backoff does not run, the key was not refused and the device is online. A save still
   * compressing waits. Resolves when the answers are applied. Never rejects.
   */
  async tick(): Promise<void> {
    await Promise.all([this.send("screenshot"), this.send("save")])
  }

  private async send(kind: Kind): Promise<void> {
    const lane = this.lanes[kind]
    if (lane.inFlight || this.stopped || this.clock.now() < lane.backoffUntil) return
    lane.inFlight = true
    try {
      await this.work
      if (this.stopped) return
      const item = this.pending.find((p) => p.kind === kind && p.ready && p.bytes !== null)
      if (!item || !this.isOnline()) return
      let result: HttpResult
      try {
        result = item.kind === "screenshot"
          ? await this.transport.postFile(`${this.endpoint}/v1/feedback/${item.eventId}/screenshot`, this.apiKey,
            "image/jpeg", null, item.bytes!)
          : await this.transport.postFile(`${this.endpoint}/v1/feedback/${item.eventId}/save`, this.apiKey,
            "application/gzip", {
              "X-File-Name": encodeURIComponent(item.name ?? "save"),
              "X-Saved-At": new Date(item.savedAt ?? 0).toISOString(),
            }, item.bytes!)
      } catch {
        result = { status: 0 }
      }
      await this.run(() => this.answered(item, result))
    } finally {
      lane.inFlight = false
    }
  }

  private async answered(item: Pending, result: HttpResult): Promise<void> {
    const status = result.status
    const what = noun(item.kind)
    const lane = this.lanes[item.kind]
    if (status >= 200 && status < 300) {
      this.info(`Sent a feedback ${what}: HTTP ${status}.`)
      lane.failures = 0
      await this.forget(item)
      return
    }
    if (status === 409) {
      this.log.warn(`The server did not store a feedback ${what} (HTTP 409): its message has one, the app takes none, `
        + "or the player reached the day's limit set in the app's settings.")
      lane.failures = 0
      await this.forget(item)
      return
    }
    if (status === 401) {
      this.log.warn("The server does not know this API key (HTTP 401): feedback files are not sent until the next page load.")
      this.stopped = true
      return
    }
    if (status === 0 || status === 408 || status === 429 || status >= 500) {
      lane.failures++
      let delay = backoff(lane.failures, this.random)
      if (result.retryAfterMs !== undefined && result.retryAfterMs > delay) delay = result.retryAfterMs
      lane.backoffUntil = this.clock.now() + delay
      this.info(`Sending a feedback ${what} failed (${status === 0 ? "no answer" : `HTTP ${status}`}): next try in ${Math.ceil(delay / 1000)} s.`)
      return
    }
    this.log.warn(`The server refused a feedback ${what} with HTTP ${status}: it was dropped.`)
    lane.failures = 0
    await this.forget(item)
  }

  private has(key: string): boolean {
    return this.pending.some((p) => keyOf(p) === key)
  }

  /* Adds the stored file `key` to the waiting ones. One that cannot be read is deleted. Inside run. */
  private async take(store: FileStore, key: string): Promise<void> {
    const { kind, eventId } = partsOf(key)
    const file = await store.get(key)
    if (!file || (kind === "save" && file.name === undefined)) {
      await store.remove(key)
      return
    }
    const item: Pending = { eventId, kind, bytes: file.bytes, stored: true, persist: true, ready: file.ready }
    if (kind === "save") {
      item.name = file.name
      item.savedAt = file.savedAt ?? 0
    }
    this.pending.push(item)
  }

  /* Takes the files other tabs stored for the messages in `lines`. Inside run. */
  private async takeOthers(lines: readonly string[]): Promise<void> {
    if (!this.store) return
    for (const key of await this.store.ids()) {
      if (!this.has(key) && indexOf(lines, partsOf(key).eventId) >= 0) await this.take(this.store, key)
    }
  }

  /*
   * Drops the oldest of a kind when a new one would pass its most. A file another tab took and uploaded is gone from
   * the store and leaves first, with no warning. Inside run.
   */
  private async makeRoom(kind: Kind): Promise<void> {
    let waiting = this.pending.filter((p) => p.kind === kind)
    if (waiting.length < most(kind)) return
    if (this.store) {
      const kept = new Set(await this.store.ids())
      for (const item of waiting) {
        if (item.stored && !kept.has(keyOf(item))) await this.forget(item)
      }
      waiting = this.pending.filter((p) => p.kind === kind)
      if (waiting.length < most(kind)) return
    }
    this.log.warn(`More than ${most(kind)} feedback ${noun(kind)}${most(kind) === 1 ? "" : "s"} wait to be sent: the oldest was dropped.`)
    await this.forget(waiting[0]!)
  }

  /* Writes an item that should be kept, once it has its bytes. A file that cannot be written waits in memory. Inside run. */
  private async write(item: Pending): Promise<void> {
    if (!item.persist || item.bytes === null) return
    const file = item.kind === "save"
      ? { bytes: item.bytes, ready: item.ready, name: item.name ?? "save", savedAt: item.savedAt ?? 0 }
      : { bytes: item.bytes, ready: item.ready }
    item.stored = this.store !== null && await this.store.put(keyOf(item), file)
    if (!item.stored) this.info(`A feedback ${noun(item.kind)} could not be kept in the browser's storage: it waits in memory.`)
  }

  /* Runs `task` after every one asked for before it. Never rejects. */
  private run(task: () => Promise<void> | void): Promise<void> {
    const next = this.work.then(task).catch((e: unknown) => this.log.warn(`Internal error: ${String(e)}`))
    this.work = next
    return next
  }

  /* Takes a file away, from the store too. Inside run. */
  private async forget(item: Pending): Promise<void> {
    const at = this.pending.indexOf(item)
    if (at >= 0) this.pending.splice(at, 1)
    if (item.stored && this.store) await this.store.remove(keyOf(item))
  }
}

/* One kind's uploads: one request at a time, and its own backoff. */
interface Lane {
  inFlight: boolean
  failures: number
  backoffUntil: number
}

function newLane(): Lane {
  return { inFlight: false, failures: 0, backoffUntil: 0 }
}

/* A save's key in the store; a screenshot's is its event id, as before saves existed. */
const SAVE_PREFIX = "save:"

function keyOf(item: Pending): string {
  return item.kind === "save" ? SAVE_PREFIX + item.eventId : item.eventId
}

function partsOf(key: string): { kind: Kind; eventId: string } {
  return key.startsWith(SAVE_PREFIX)
    ? { kind: "save", eventId: key.slice(SAVE_PREFIX.length) }
    : { kind: "screenshot", eventId: key }
}

function most(kind: Kind): number {
  return kind === "screenshot" ? AttachmentUploads.maxScreenshots : AttachmentUploads.maxSaves
}

function noun(kind: Kind): string {
  return kind === "screenshot" ? "screenshot" : "save file"
}

/* The index of the line that is the event `eventId`, -1 when none. */
function indexOf(lines: readonly string[], eventId: string): number {
  const key = `{"event_id":${JSON.stringify(eventId)}`
  return lines.findIndex((line) => line.startsWith(key))
}
