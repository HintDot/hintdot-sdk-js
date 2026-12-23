import { BEACON_BYTES, type Clock, type HttpResult, type Log, type RandomSource, type Transport } from "./host"
import { iso } from "./ids"
import { EventQueue, utf8Length, type QueuedBatch } from "./queue"
import { backoff, decide } from "./sendPolicy"
import { epochOf } from "./state"

/** Where and how a {@link Dispatcher} sends. */
export interface DispatcherSettings {
  /** The ingestion URL, `…/v1/events`. */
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
  /**
   * Told the app's data epoch and the refused batch's lines when the server refused a batch made for another epoch
   * (HTTP 409, `DATA_EPOCH_CHANGED`): the app's data was deleted there. The batch is out of the queue by then: the
   * listener decides what of it to queue again.
   */
  dataEpochChanged?: (epoch: number, refused: readonly string[]) => void
  /** The app's data epoch each batch is made for, read as each envelope is built. Null: the batch names none. */
  knownDataEpoch?: () => number | null
  /** Told the lines of each batch the server stored and the indices among them it refused. */
  stored?: (lines: readonly string[], refused: ReadonlySet<number>) => void
  /** Told the lines of each batch dropped unsent: refused whole but for deleted data, or an event too large. */
  dropped?: (lines: readonly string[]) => void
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
  /* Events held in memory only ({@link hold}), oldest first. Each goes in a request of its own, before the queue. */
  private readonly held: string[] = []
  /* The held event a request in flight carries, null without one: a closing page does not hand it again. */
  private sendingHeld: string | null = null

  /** The most events {@link hold} keeps. A further one drops the oldest. */
  static readonly maxHeld = 50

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
   * no request is in flight, the device is online and no other tab is sending. An event held in memory
   * ({@link hold}) goes first, alone. Else writes the buffered events first, so the newest go too. Resolves when
   * the answer is applied and, when {@link flush} was called meanwhile, the attempt that follows it. Never rejects.
   * `heldOnly` sends only what {@link hold} keeps and leaves the queue alone.
   */
  async tick(heldOnly = false): Promise<void> {
    const now = this.clock.now()
    if (this.closed || this.inFlight || this.stopped || now < this.backoffUntil) return
    if (now < this.nextLook && !this.flushRequested) return
    if (heldOnly && this.held.length === 0) return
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
    if (!heldOnly) this.queue.persist()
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
    if (this.flushRequested && !this.closed) await this.tick(heldOnly)
  }

  /**
   * Keeps one event line in memory only, never in the storage, and sends it at the next {@link tick} that may send,
   * before the queue. A failed send keeps it for the next try while the page lives. Past {@link Dispatcher.maxHeld}
   * the oldest is dropped with a warning.
   */
  hold(json: string): void {
    if (this.held.length >= Dispatcher.maxHeld) {
      this.held.shift()
      this.log.warn(`More than ${Dispatcher.maxHeld} events wait in memory to be sent: the oldest was dropped.`)
    }
    this.held.push(json)
    this.flushRequested = true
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
   * transport has a beacon the events held in memory ({@link hold}) are handed to the browser first, all in one
   * body, since the page takes them along: all but the one a request in flight carries, which is not sent twice. That
   * request outlives the page when it went with `keepalive`, which the transport gives a body only while the 64 KB
   * have room: a message at its limits can take more after JSON escaping, and is then lost with the page (accepted,
   * how often is unknown). Then the newest queued events (the session's end), in the room left, which
   * stay queued: no answer comes, so the next visit sends them again and the server drops the repeats by
   * `event_id`. A browser that refuses three beacons has its 64 KB taken, which a request would need too: nothing
   * more is tried, and the next visit sends the queue. Without a beacon a request started now outlives the page.
   * Skipped during a backoff (a 429 holds here too), offline and after a stop. The beacon goes also while a request
   * is in flight: closing a visible tab hides it first, and the send that started then (or waits for the lock)
   * holds an older batch, not the session's end. `heldOnly` hands only the held events and leaves the queue and the
   * storage alone.
   */
  async exit(heldOnly = false): Promise<void> {
    if (this.closed || this.stopped || this.clock.now() < this.backoffUntil || !this.isOnline()) return
    if (heldOnly && this.held.length === 0) return
    if (!heldOnly) this.queue.persist()
    if (this.transport.beacon && this.transport.canBeacon?.() !== false) {
      /* A browser that refuses a body (it is over the room left, which it does not tell) may take a smaller one. */
      let room = this.transport.beaconRoom?.() ?? BEACON_BYTES
      /* Beacons and keepalive requests share the room: what the held events took is gone. */
      room -= this.beaconHeld(room)
      if (heldOnly) return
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

  /*
   * Hands the held events but the one on the wire to the browser in one beacon, oldest first, each that fits in
   * what is left of `room`. Returns the body's bytes, 0 when none went. Three tries, each smaller, as for the queue.
   */
  private beaconHeld(room: number): number {
    const waiting = this.held.filter((line) => line !== this.sendingHeld)
    for (let tries = 0; waiting.length > 0 && tries < 3; tries++, room = Math.floor(room / 4)) {
      const now = this.clock.now()
      let left = room - utf8Length(this.body({ keys: [], lines: [] }, now))
      const lines: string[] = []
      for (const line of waiting) {
        const size = utf8Length(line) + 1
        /* One too large for the room left must not keep the shorter ones after it, as the queue's newest does. */
        if (size > left) continue
        lines.push(line)
        left -= size
      }
      if (lines.length === 0) break
      const body = this.body({ keys: [], lines }, now)
      if (this.transport.beacon!(this.settings.url, body)) {
        this.info(`Handed ${lines.length} event(s) held in memory to the browser to send as the page closes.`)
        return utf8Length(body)
      }
    }
    if (waiting.length > 0) this.log.warn(`The browser took no beacon: ${waiting.length} event(s) held in memory are lost with the page.`)
    return 0
  }

  /** Starts no request from now on. A request already on the wire finishes and its answer is applied. */
  close(): void {
    this.closed = true
  }

  /** Forgets the backoff and a pending {@link flush}: the queue was cleared. Events held in memory stay. */
  reset(): void {
    this.failures = 0
    this.backoffUntil = 0
    this.flushRequested = false
    this.maxLines = EventQueue.maxEventsPerBatch
  }

  private async attempt(): Promise<void> {
    const held = this.held.length > 0
    /* A held event has no storage key: the answer takes it out of memory. */
    const batch = held ? { keys: [], lines: [this.held[0]!] } : this.queue.oldest(this.maxLines)
    if (!batch) return
    let result: HttpResult
    this.sendingHeld = held ? batch.lines[0]! : null
    try {
      result = await this.transport.post(this.settings.url, this.body(batch, this.clock.now()))
    } catch (e) {
      this.log.warn(`Sending failed: ${String(e)}`)
      result = { status: 0 }
    } finally {
      this.sendingHeld = null
    }
    this.onAnswer(batch, result, held)
  }

  /* Takes a sent or dropped batch away: a held event from memory, a stored batch from the storage. */
  private remove(batch: QueuedBatch, held: boolean): void {
    if (!held) {
      this.queue.delete(batch)
      return
    }
    const at = this.held.indexOf(batch.lines[0]!)
    if (at >= 0) this.held.splice(at, 1)
  }

  private onAnswer(batch: QueuedBatch, result: HttpResult, held: boolean): void {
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
        this.remove(batch, held)
        if (!held) this.maxLines = EventQueue.maxEventsPerBatch
        const epoch = epochOf(data?.data_epoch)
        if (epoch !== null) this.settings.dataEpoch?.(epoch)
        this.settings.stored?.(batch.lines, refusedIndices(data))
        break
      }
      case "drop": {
        const changed = changedEpoch(result)
        if (changed === null) {
          this.log.warn(`The server rejected a batch of ${count} event(s) with HTTP ${result.status}: it was dropped.`)
        } else {
          this.info(`The app's data was deleted on the server: a batch of ${count} event(s) made for it was dropped.`)
        }
        this.remove(batch, held)
        if (changed !== null) this.settings.dataEpochChanged?.(changed, batch.lines)
        else this.settings.dropped?.(batch.lines)
        break
      }
      case "split": {
        const outcome = held ? "single" : this.queue.split(batch)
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
          this.remove(batch, held)
          this.settings.dropped?.(batch.lines)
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
    /*
     * Answered: the rest of a backlog goes at the next tick, new events at the interval. A held event took the
     * attempt a flush asked for, so the queue is looked at next too.
     */
    this.failures = 0
    this.backoffUntil = 0
    this.nextLook = held || this.held.length > 0 || this.queue.hasStored() ? 0 : now + this.settings.intervalMs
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
    const epoch = this.settings.knownDataEpoch?.() ?? null
    const head = `{"api_key":${JSON.stringify(this.settings.apiKey)},"sent_at":${JSON.stringify(iso(now))},`
      + `"sdk":${JSON.stringify(this.settings.sdk)},${epoch === null ? "" : `"data_epoch":${epoch},`}"events":[`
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

/* The indices of the events the server stored the batch without, as its answer names them. */
function refusedIndices(data: Record<string, unknown> | null): ReadonlySet<number> {
  const indices = new Set<number>()
  const refused = data?.refused
  if (!Array.isArray(refused)) return indices
  for (const entry of refused) {
    const index = entry && typeof entry === "object" ? (entry as { index?: unknown }).index : undefined
    if (typeof index === "number") indices.add(index)
  }
  return indices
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

/* The app's data epoch a refusal names when the batch was made for another one (409 DATA_EPOCH_CHANGED), else null. */
function changedEpoch(result: HttpResult): number | null {
  if (result.status !== 409 || !result.body) return null
  try {
    const answer = JSON.parse(result.body) as { code?: unknown; args?: { dataEpoch?: unknown } } | null
    return answer?.code === "DATA_EPOCH_CHANGED" ? epochOf(answer.args?.dataEpoch) : null
  } catch {
    return null
  }
}
