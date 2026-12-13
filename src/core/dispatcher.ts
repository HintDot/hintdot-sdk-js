import { BEACON_BYTES, type Clock, type HttpResult, type Log, type RandomSource, type Transport } from "./host"
import { iso } from "./ids"
import { EventQueue, utf8Length, type QueuedBatch } from "./queue"
import { backoff, decide } from "./sendPolicy"
import { epochOf } from "./state"

/** Where and how a {@link Dispatcher} sends. */
export interface DispatcherSettings {
  /** The ingestion URL, `…/api/v1/events`. */
  url: string
  /** The app's ingestion key, sent in the body so the browser needs no CORS preflight. */
  apiKey: string
  /** The SDK and its version, `js/0.1.0`: marks the batch as an SDK's. */
  sdk: string
  /** How often to look for queued batches while nothing else asks for a send, in milliseconds. */
  intervalMs: number
  /** True to tell {@link Log.info} each send's outcome and going offline. */
  verbose: boolean
  /** Told the app's data epoch (`data_epoch`, epoch milliseconds) each accepted batch's answer names. */
  dataEpoch?: (epoch: number) => void
}

/** Where sending stands: the last answer, a running backoff, a stop. */
export interface SendState {
  /** The HTTP status of the last answer on this page, 0 when no answer came. Null before the first. */
  lastStatus: number | null
  /** When the last attempt ended. Null before the first. */
  lastAnswerAt: number | null
  /** The next attempt's earliest time during a backoff. Null without one. */
  retryAt: number | null
  /** True once the server answered 401: nothing is sent until the next page load. */
  stopped: boolean
}

/**
 * Runs `send` while no other tab of the game sends, and resolves true. Resolves false without running it
 * when another tab is sending. The browser layer passes Web Locks, tests a plain call.
 */
export type SendLock = (send: () => Promise<void>) => Promise<boolean>

/** A lock that never waits: one tab, or a browser without Web Locks. */
export const noLock: SendLock = async (send) => {
  await send()
  return true
}

/**
 * Sends the queue's batches, oldest first and one request at a time, and applies the send policy to each
 * answer. The envelope is built at each attempt, so `sent_at` is always that attempt's device time: the
 * server corrects the device clock from it.
 */
export class Dispatcher {
  private inFlight = false
  private stopped = false
  private closed = false
  private failures = 0
  private nextLook = 0
  private backoffUntil = 0
  private lastStatus: number | null = null
  private lastAnswerAt: number | null = null
  private offline = false
  /* Kept across a request in flight, a backoff and going offline, so the answer's interval cannot drop it. */
  private flushRequested = false
  /* After a 413 on several stored batches: fewer events in the next request. */
  private maxLines = EventQueue.maxEventsPerBatch

  constructor(
    private readonly queue: EventQueue,
    private readonly transport: Transport,
    private readonly clock: Clock,
    private readonly isOnline: () => boolean,
    private readonly lock: SendLock,
    private readonly log: Log,
    private readonly random: RandomSource,
    private readonly settings: DispatcherSettings,
  ) {}

  /** The last answer, a running backoff and a stop. */
  get state(): SendState {
    const now = this.clock.now()
    return {
      lastStatus: this.lastStatus,
      lastAnswerAt: this.lastAnswerAt,
      retryAt: this.backoffUntil > now ? this.backoffUntil : null,
      stopped: this.stopped,
    }
  }

  /** True while a request is on the wire. */
  get busy(): boolean {
    return this.inFlight
  }

  /**
   * Starts an attempt when one is due: the interval has passed or {@link flush} was called, no backoff runs,
   * no request is in flight, the device is online and no other tab is sending. Writes the buffered events
   * first, so the newest go too. Resolves when the answer is applied and, when {@link flush} was called
   * meanwhile, the attempt that follows it. Never rejects.
   */
  async tick(): Promise<void> {
    const now = this.clock.now()
    if (this.closed || this.inFlight || this.stopped || now < this.backoffUntil) return
    if (now < this.nextLook && !this.flushRequested) return
    this.nextLook = now + this.settings.intervalMs
    if (!this.isOnline()) {
      if (!this.offline) {
        this.offline = true
        this.info("The device is offline: sending waits for the network.")
      }
      return
    }
    this.offline = false
    this.flushRequested = false
    this.queue.persist()
    this.inFlight = true
    try {
      const sent = await this.lock(() => this.attempt())
      if (!sent) this.info("Another tab of the game is sending: this one waits.")
    } catch (e) {
      this.log.warn(`Sending failed: ${String(e)}`)
    } finally {
      this.inFlight = false
    }
    /* Asked for during the request: a hidden tab may not tick again for a minute. */
    if (this.flushRequested && !this.closed) await this.tick()
  }

  /**
   * Makes the next {@link tick} that may send do so without waiting for the interval: at once, right after
   * the answer to a request in flight, at the end of a running backoff, or when the device is back online.
   */
  flush(): void {
    this.flushRequested = true
  }

  /**
   * One last send at once, without waiting for the interval or another tab: the page is going away. Where the
   * transport has a beacon the newest events (the session's end) are handed to the browser, which sends them
   * after the page is gone, and stay queued: no answer comes, so the next visit sends them again and the server
   * drops the repeats by `event_id`. A browser that refuses three beacons has its 64 KB taken, which a request
   * would need too: nothing more is tried, and the next visit sends the queue. Without a beacon a request
   * started now outlives the page. Skipped during a backoff, offline and after a stop. The beacon goes also while a request is in flight: closing a visible tab hides it first, and the
   * send that started then (or waits for the lock) holds an older batch, not the session's end.
   */
  async exit(): Promise<void> {
    if (this.closed || this.stopped || this.clock.now() < this.backoffUntil || !this.isOnline()) return
    this.queue.persist()
    if (this.transport.beacon && this.transport.canBeacon?.() !== false) {
      /* A browser that refuses a body (it is over the room left, which it does not tell) may take a smaller one. */
      let room = this.transport.beaconRoom?.() ?? BEACON_BYTES
      for (let tries = 0; tries < 3; tries++, room = Math.floor(room / 4)) {
        const now = this.clock.now()
        const lines = this.queue.newest(this.maxLines, room - utf8Length(this.body({ keys: [], lines: [] }, now)))
        if (lines.length === 0) break
        if (this.transport.beacon(this.settings.url, this.body({ keys: [], lines }, now))) {
          this.info(`Handed ${lines.length} event(s) to the browser to send as the page closes.`)
          return
        }
      }
      this.info("The browser took no beacon: the queue goes with the next visit.")
      return
    }
    if (this.inFlight) return
    this.inFlight = true
    try {
      await this.attempt()
    } finally {
      this.inFlight = false
    }
  }

  /** Starts no request from now on. A request already on the wire finishes and its answer is applied. */
  close(): void {
    this.closed = true
  }

  /** Forgets the backoff and a pending {@link flush}: the queue was cleared. */
  reset(): void {
    this.failures = 0
    this.backoffUntil = 0
    this.flushRequested = false
    this.maxLines = EventQueue.maxEventsPerBatch
  }

  private async attempt(): Promise<void> {
    const batch = this.queue.oldest(this.maxLines)
    if (!batch) return
    let result: HttpResult
    try {
      result = await this.transport.post(this.settings.url, this.body(batch, this.clock.now()))
    } catch (e) {
      this.log.warn(`Sending failed: ${String(e)}`)
      result = { status: 0 }
    }
    this.onAnswer(batch, result)
  }

  private onAnswer(batch: QueuedBatch, result: HttpResult): void {
    const decision = decide(result, this.failures + 1, this.random)
    const now = this.clock.now()
    const count = batch.lines.length
    this.lastStatus = result.status
    this.lastAnswerAt = now
    switch (decision.action) {
      case "delete":
      {
        this.info(`Sent ${count} event(s): HTTP ${result.status}.`)
        const data = answerData(result.body)
        this.logRefused(batch, data)
        this.queue.delete(batch)
        this.maxLines = EventQueue.maxEventsPerBatch
        const epoch = epochOf(data?.data_epoch)
        if (epoch !== null) this.settings.dataEpoch?.(epoch)
        break
      }
      case "drop":
        this.log.warn(`The server rejected a batch of ${count} event(s) with HTTP ${result.status}: it was dropped.`)
        this.queue.delete(batch)
        break
      case "split": {
        const outcome = this.queue.split(batch)
        if (outcome === "failed") {
          /* The batch stays whole: it is split at a later attempt, after a pause as for a failed send. */
          this.failures++
          this.backoffUntil = now + backoff(this.failures, this.random)
          this.info(`A batch of ${count} event(s) is too large (HTTP 413) and could not be split now: next try in ${seconds(this.backoffUntil - now)}.`)
          return
        }
        /* Either way the next request takes half: the two halves must not go out together again. */
        if (outcome !== "single") this.maxLines = Math.max(1, Math.floor(count / 2))
        if (outcome === "single") {
          this.log.warn("An event is larger than the server accepts (HTTP 413): it was dropped.")
          this.queue.delete(batch)
        } else {
          this.info(`A batch of ${count} event(s) is too large (HTTP 413): the halves go next.`)
        }
        break
      }
      case "stop":
        this.log.warn("The server does not know this API key (HTTP 401). Sending stops until the next page load, and queued events are kept.")
        this.stopped = true
        return
      case "retry":
        this.failures++
        this.backoffUntil = now + decision.delayMs
        this.info(`Sending ${count} event(s) failed (${result.status === 0 ? "no answer" : `HTTP ${result.status}`}): next try in ${seconds(decision.delayMs)}.`)
        return
    }
    /* Answered: the rest of a backlog goes at the next tick, new events at the interval. */
    this.failures = 0
    this.backoffUntil = 0
    this.nextLook = this.queue.hasStored() ? 0 : now + this.settings.intervalMs
  }

  /*
   * The events the server stored the batch without, named in its answer as refused: [{index, reason, field}].
   * One warning each, so a rule the device does not check still shows in the console. Another shape is ignored.
   */
  private logRefused(batch: QueuedBatch, data: Record<string, unknown> | null): void {
    const refused = data?.refused
    if (!Array.isArray(refused)) return
    for (const entry of refused) {
      if (!entry || typeof entry !== "object") continue
      const { index, reason, field } = entry as { index?: unknown; reason?: unknown; field?: unknown }
      const line = typeof index === "number" ? batch.lines[index] : undefined
      const name = line === undefined ? "?" : eventName(line)
      this.log.warn(`The server refused the event "${name}": ${typeof reason === "string" ? reason : "unknown reason"}${typeof field === "string" && field ? ` (${field})` : ""}.`)
    }
  }

  private body(batch: QueuedBatch, now: number): string {
    const head = `{"api_key":${JSON.stringify(this.settings.apiKey)},"sent_at":${JSON.stringify(iso(now))},`
      + `"sdk":${JSON.stringify(this.settings.sdk)},"events":[`
    return `${head}${batch.lines.join(",")}]}`
  }

  private info(message: string): void {
    if (this.settings.verbose) this.log.info(message)
  }
}

/* The answer's data object, or null when the body is not JSON of the server's envelope. */
function answerData(body: string | undefined): Record<string, unknown> | null {
  if (!body) return null
  try {
    const data = (JSON.parse(body) as { data?: unknown } | null)?.data
    return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null
  } catch {
    return null
  }
}

function seconds(ms: number): string {
  return `${Math.ceil(ms / 1000)} s`
}

function eventName(line: string): string {
  try {
    const name = (JSON.parse(line) as { name?: unknown }).name
    return typeof name === "string" ? name : "?"
  } catch {
    return "?"
  }
}
