import type { Clock, HttpResult, Log, PictureStore, RandomSource, Transport } from "./host"
import { backoff } from "./sendPolicy"

interface Pending {
  eventId: string
  jpeg: Uint8Array
  /* Written to the picture store: deleted from it when the picture goes. */
  stored: boolean
  /* Its message was stored by the server: it may be uploaded. */
  ready: boolean
}

/**
 * Feedback screenshots waiting to be uploaded. A picture goes in a request of its own once the server stored its
 * message ({@link stored}), never before, because the server takes a picture only for a message it has. A message
 * dropped or refused takes its picture with it. With consent a picture also waits in the picture store, so a page
 * closed or offline sends it at the next load. Without consent it lives in memory only and is lost with the page.
 * At most {@link ScreenshotUploads.maxWaiting} wait: a further one drops the oldest.
 *
 * The store is asynchronous: every change runs after the ones before it, so a picture added and then stored or
 * cleared is never seen out of order. The game's tabs share the store, and a tab loads what the others left. Two tabs
 * may then upload one picture, and the server's 409 ends the second.
 */
export class ScreenshotUploads {
  /** The most pictures that wait, as many as one session may store. */
  static readonly maxWaiting = 3

  private readonly pending: Pending[] = []
  private work: Promise<void> = Promise.resolve()
  private inFlight = false
  private stopped = false
  private failures = 0
  private backoffUntil = 0

  constructor(
    private readonly endpoint: string,
    private readonly apiKey: string,
    private readonly transport: Transport,
    private readonly store: PictureStore | null,
    private readonly clock: Clock,
    private readonly isOnline: () => boolean,
    private readonly log: Log,
    private readonly random: RandomSource,
    private readonly info: (message: string) => void,
  ) {}

  /** How many pictures wait in this page, in memory and in the store. */
  get count(): number {
    return this.pending.length
  }

  /** Resolves once every change asked for so far is done. */
  idle(): Promise<void> {
    return this.work
  }

  /** Picks up the pictures earlier pages and the game's other tabs left in the store, oldest first. */
  load(): Promise<void> {
    return this.run(async () => {
      if (!this.store) return
      /* Event ids are UUIDv7: by id is by time. */
      for (const id of (await this.store.ids()).sort()) {
        if (this.pending.some((p) => p.eventId === id)) continue
        const picture = await this.store.get(id)
        if (picture) this.pending.push({ eventId: id, jpeg: picture.jpeg, stored: true, ready: picture.ready })
        else await this.store.remove(id)
      }
      this.pending.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0))
      while (this.pending.length > ScreenshotUploads.maxWaiting) await this.forget(this.pending[0]!)
    })
  }

  /**
   * Keeps the picture of the message `eventId` until the message is stored. `persist` writes it to the store too,
   * for a message in the stored queue. A picture that cannot be written waits in memory.
   */
  add(eventId: string, jpeg: Uint8Array, persist: boolean): void {
    void this.run(async () => {
      if (this.pending.length >= ScreenshotUploads.maxWaiting) {
        this.log.warn(`More than ${ScreenshotUploads.maxWaiting} feedback screenshots wait to be sent: the oldest was dropped.`)
        await this.forget(this.pending[0]!)
      }
      const item: Pending = { eventId, jpeg, stored: false, ready: false }
      this.pending.push(item)
      if (!persist) return
      item.stored = this.store !== null && await this.store.put(eventId, { jpeg, ready: false })
      if (!item.stored) this.info("A feedback screenshot could not be kept in the browser's storage: it waits in memory.")
    })
  }

  /** A batch the server stored: its messages' pictures may go, those of the messages it refused are dropped. */
  stored(lines: readonly string[], refused: ReadonlySet<number>): void {
    void this.run(async () => {
      for (const item of [...this.pending]) {
        if (item.ready) continue
        const index = indexOf(lines, item.eventId)
        if (index < 0) continue
        if (refused.has(index)) {
          this.log.warn("The server refused a feedback message: its screenshot is not sent.")
          await this.forget(item)
          continue
        }
        item.ready = true
        /* Not written: still ready in this page. A next load that finds it waiting drops it with the oldest. */
        if (item.stored && this.store) await this.store.put(item.eventId, { jpeg: item.jpeg, ready: true })
      }
    })
  }

  /** A batch dropped unsent: its messages will never be stored, so their pictures go too. */
  dropped(lines: readonly string[]): void {
    void this.run(async () => {
      for (const item of [...this.pending]) {
        if (!item.ready && indexOf(lines, item.eventId) >= 0) await this.forget(item)
      }
    })
  }

  /**
   * Drops every waiting picture, in memory and in the store, the other tabs' included, as the queue is cleared: a
   * "no", an opt-out. An upload already on the wire still ends.
   */
  clear(): void {
    this.clearExcept(null)
  }

  /**
   * As {@link clear}, keeping the pictures of the messages `kept` names by event id (null keeps none): the app's data
   * was deleted on the server, and these messages are queued again.
   */
  clearExcept(kept: ReadonlySet<string> | null): void {
    void this.run(async () => {
      for (const item of [...this.pending]) {
        if (!kept?.has(item.eventId)) await this.forget(item)
      }
      if (!this.store) return
      for (const id of await this.store.ids()) {
        if (!kept?.has(id)) await this.store.remove(id)
      }
    })
  }

  /**
   * Uploads the oldest picture whose message is stored, one request at a time, when no backoff runs, the key was not
   * refused and the device is online. Resolves when its answer is applied. Never rejects.
   */
  async tick(): Promise<void> {
    if (this.inFlight || this.stopped || this.clock.now() < this.backoffUntil) return
    this.inFlight = true
    try {
      await this.work
      const item = this.pending.find((p) => p.ready)
      if (!item || !this.isOnline()) return
      let result: HttpResult
      try {
        result = await this.transport.postJpeg(`${this.endpoint}/v1/feedback/${item.eventId}/screenshot`, this.apiKey, item.jpeg)
      } catch {
        result = { status: 0 }
      }
      await this.run(() => this.answered(item, result))
    } finally {
      this.inFlight = false
    }
  }

  private async answered(item: Pending, result: HttpResult): Promise<void> {
    const status = result.status
    if ((status >= 200 && status < 300) || status === 409) {
      /* Stored, or the message has one already or its session has its cap: either way nothing to send. */
      this.info(`Sent a feedback screenshot: HTTP ${status}.`)
      this.failures = 0
      await this.forget(item)
      return
    }
    if (status === 401) {
      this.log.warn("The server does not know this API key (HTTP 401): feedback screenshots are not sent until the next page load.")
      this.stopped = true
      return
    }
    if (status === 0 || status === 408 || status === 429 || status >= 500) {
      this.failures++
      let delay = backoff(this.failures, this.random)
      if (result.retryAfterMs !== undefined && result.retryAfterMs > delay) delay = result.retryAfterMs
      this.backoffUntil = this.clock.now() + delay
      this.info(`Sending a feedback screenshot failed (${status === 0 ? "no answer" : `HTTP ${status}`}): next try in ${Math.ceil(delay / 1000)} s.`)
      return
    }
    this.log.warn(`The server refused a feedback screenshot with HTTP ${status}: it was dropped.`)
    this.failures = 0
    await this.forget(item)
  }

  /* Runs `task` after every one asked for before it. Never rejects. */
  private run(task: () => Promise<void> | void): Promise<void> {
    const next = this.work.then(task).catch((e: unknown) => this.log.warn(`Internal error: ${String(e)}`))
    this.work = next
    return next
  }

  /* Takes a picture away, from the store too. Inside run. */
  private async forget(item: Pending): Promise<void> {
    const at = this.pending.indexOf(item)
    if (at >= 0) this.pending.splice(at, 1)
    if (item.stored && this.store) await this.store.remove(item.eventId)
  }
}

/* The index of the line that is the event `eventId`, -1 when none. */
function indexOf(lines: readonly string[], eventId: string): number {
  const key = `{"event_id":${JSON.stringify(eventId)}`
  return lines.findIndex((line) => line.startsWith(key))
}
