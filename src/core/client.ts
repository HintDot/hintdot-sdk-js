import { reportRank, type ClientConfig, type ClientHost } from "./config"
import { Dispatcher, type SendState } from "./dispatcher"
import { ErrorFilter, type StackFrame } from "./errors"
import { eventJson, type HintDotEvent } from "./event"
import { FrameStats, addFrameProps } from "./frames"
import type { Log } from "./host"
import { anonymousWeekOf, keyHash, uuidV7 } from "./ids"
import { EventQueue } from "./queue"
import { EventRules, checkEvent, cut, type Props } from "./rules"
import { SESSION_TIMEOUT_MS, SessionTracker, type SessionOwner, type SessionSnapshot } from "./session"
import { noQuery, onlyExtensions, parseStack, shortLines } from "./stack"
import { StateStore, freshState, type HintDotConsent, type SdkState } from "./state"

/** What the SDK holds and how sending goes, for a developer's debug overlay. */
export interface HintDotStatus {
  /** Events stored or buffered, waiting to be sent. */
  queued: number
  /** Events held in memory until the player answers (full mode). Never sent without a yes. */
  held: number
  /** The last send attempt, a running backoff and a stop. */
  sending: SendState
}

/** The kind of a console line, for {@link HintDotClient.reportLog}. */
export type ConsoleKind = "error" | "warn" | "log"

/** The ingestion path under the endpoint. */
export const INGEST_PATH = "/api/v1/events"
/** How often the open session is saved for recovery after a closed tab. */
export const SAVE_INTERVAL_MS = 10_000
/** How often queued events are sent in a release build. */
export const SEND_INTERVAL_MS = 30_000
/** How often queued events are sent in a development build. */
export const DEBUG_SEND_INTERVAL_MS = 2_000
/**
 * The longest an active session goes without an event: after this long a `heartbeat` tells the server the
 * session is still played. The server counts a session silent after 90 seconds with no event.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000
/** The most events full mode holds in memory while it waits for the player's answer. */
export const MAX_HELD = 1000
/** The most distinct levels the SDK counts. */
export const MAX_COUNTED_LEVELS = 1000

export const LEVEL_START = "level_start"
export const LEVEL_COMPLETE = "level_complete"
export const LEVEL_FAIL = "level_fail"
export const HEARTBEAT = "heartbeat"
/** The property the SDK adds to each level event: the start's number among the install's starts of the level. */
export const ATTEMPT_PROP = "attempt"
/** The property the SDK adds to each level event: the install's completes of the level before it. */
export const PASSES_PROP = "passes"

/**
 * The engine-free SDK: consent, sessions, automatic events, the stored queue and sending, as the C# core
 * under HintDot's Unity SDK. The browser layer owns one instance per page and forwards the page's lifecycle.
 *
 * Call {@link start} once, then {@link tick} about every second, {@link frame} once per rendered frame, and
 * {@link onFocus}, {@link onPause} and {@link quit} as the page reports them. Calls before {@link start} or
 * after {@link quit} are ignored.
 *
 * Full mode waits for the player's answer: until {@link setConsent} the events are held in memory only, and
 * nothing is stored or sent. `true` sends what was held under a new install id and collects from then on.
 * `false` drops what was held, or the id and its queue after an earlier `true`, and stops collecting.
 * Anonymous mode collects from {@link start} without an identifier, whatever the answer. {@link setOptOut}
 * with `true` stops all collection in either mode.
 *
 * Several tabs of one game share the stored state and queue: each plays its own session, one sends at a time,
 * and an answer given in one reaches the others through {@link syncState}.
 *
 * Never throws for bad input or storage: problems go to the host's log.
 */
export class HintDotClient {
  private readonly log: Log
  private readonly store: StateStore
  private readonly queue: EventQueue
  private readonly dispatcher: Dispatcher
  private readonly tracker = new SessionTracker()
  private readonly errors = new ErrorFilter()
  /* Warnings and other console lines have caps of their own, so they never crowd out the errors. */
  private readonly warnings = new ErrorFilter()
  private readonly logs = new ErrorFilter()
  private readonly frameStats = new FrameStats()
  private held: HintDotEvent[] = []
  private heldFullWarned = false
  private levelsFullWarned = false
  /* The level of the session's open start, null when its last level event was an outcome or none was sent. */
  private openLevel: string | null = null
  private state: SdkState = freshState()
  private started = false
  private closed = false
  private lastSave = 0
  private lastEmit = 0
  private loading = false
  private quality: string | null = null
  /* The device keys the open session's session_start carried: null for a session this page did not start. */
  private startDevice: ReadonlySet<string> | null = null

  /** Throws when the key or the endpoint is empty: the one mistake that is the developer's to fix at once. */
  constructor(
    private readonly config: ClientConfig,
    private readonly host: ClientHost,
  ) {
    if (!config.apiKey || !config.endpoint) throw new Error("HintDot: an API key and an endpoint are required.")
    this.log = host.log
    const prefix = `hintdot.${keyHash(config.apiKey)}.`
    this.store = new StateStore(host.store, prefix, this.log)
    this.queue = new EventQueue(host.store, prefix, host.clock, this.log, host.random)
    this.dispatcher = new Dispatcher(this.queue, host.transport, host.clock, host.isOnline, host.lock, this.log,
      host.random, {
        url: config.endpoint.replace(/\/+$/, "") + INGEST_PATH,
        apiKey: config.apiKey,
        sdk: config.sdk,
        intervalMs: config.debug ? DEBUG_SEND_INTERVAL_MS : SEND_INTERVAL_MS,
        verbose: config.verboseLog,
        dataEpoch: (epoch) => this.onDataEpoch(epoch),
      })
  }

  /** The storage keys of the shared state: a write to one of them by another tab calls for {@link syncState}. */
  get stateKeys(): readonly string[] {
    return [this.store.stateKey, this.store.answersKey]
  }

  /** The player's stored consent answer. */
  get consent(): HintDotConsent {
    return this.state.consent
  }

  /** True while the player has opted out of all collection. */
  get optedOut(): boolean {
    return this.state.optedOut
  }

  /** What is queued and held and how sending goes. Reads the storage: a few times a second at most. */
  status(): HintDotStatus {
    return { queued: this.queue.count(), held: this.held.length, sending: this.dispatcher.state }
  }

  /** Loads the stored state and, unless nothing is collected, starts a session. Idempotent. */
  start(): void {
    if (this.started) return
    this.started = true
    this.state = this.store.load()
    if (!this.collecting) {
      this.queue.clear()
      this.forget(this.state)
      return
    }
    this.begin(this.host.clock.now())
  }

  /**
   * Ends the sessions that tabs which are gone left open (`reason: recovered`, at their last activity). A
   * session of a tab in `alive` is that tab's to end. Without `alive` (no Web Locks in this browser) a session
   * counts as left once it has been quiet for the session timeout, which it could not survive anyway.
   */
  recover(alive: ReadonlySet<string> | null): void {
    if (!this.open || !this.collecting) return
    const now = this.host.clock.now()
    for (const { tabId, session } of this.store.sessions()) {
      if (tabId === this.host.tabId) continue
      const left = alive ? !alive.has(tabId) : now - session.lastActivity >= SESSION_TIMEOUT_MS
      if (!left) continue
      this.store.saveSession(tabId, null)
      const props = sessionEndProps(session, session.lastActivity, "recovered")
      props.cause = "unknown"
      this.emit("session_end", props, session.lastActivity, session.id, session.nextSeq, "", [], null, session.owner)
      this.info(`Ended a session another tab left open (${session.id}).`)
    }
  }

  /**
   * Queues a custom event. Dropped with a warning when it breaks the server's rules, silently while nothing is
   * collected. An event marks the game active again. The level events (`level_start`, `level_complete`,
   * `level_fail`) are sent with the next tick and carry the install's counts of their `level` (`attempt`,
   * `passes`) in place of any the game gave.
   */
  track(name: string, props?: Record<string, unknown>): void {
    if (!this.open) return
    if (!this.collecting) {
      this.info(`Dropped "${String(name)}": ${this.state.optedOut ? "the player opted out." : "the player said no."}`)
      return
    }
    const check = checkEvent(name, props)
    if (!check.props) {
      this.log.warn(check.problem)
      return
    }
    const clean = check.props
    const now = this.host.clock.now()
    this.wake(now)
    const level = name === LEVEL_START || name === LEVEL_COMPLETE || name === LEVEL_FAIL
    let epoch: number | null = null
    if (level) {
      /* A session that timed out ends first: its open start must not be closed by the next session's outcome. */
      this.ensureSession(now)
      const closes = this.closeLevel(name, clean)
      if (this.countLevel(name, clean, closes)) epoch = this.state.dataEpoch
    }
    this.trackLocked(name, clean, now, "", [], epoch)
    /* A funnel step: a player who quits before the interval and never returns would lose it. */
    if (level) this.dispatcher.flush()
  }

  /**
   * Queues an `error` event for an uncaught error: its stack read into `frames`, once per type and first
   * in-app frame per session, at most 50 distinct ones. Addresses lose their query. An error raised only in
   * browser extensions is dropped. `fallbackFrames` stand for the stack an error without one lacks.
   */
  reportError(type: string, message: string, stack: string, fallbackFrames: StackFrame[] = []): void {
    if (reportRank[this.config.reportLevel] < reportRank.exceptions || !this.open || !this.collecting) return
    this.queueFault("error", type, message, stack, this.errors, false, fallbackFrames)
  }

  /**
   * Queues a console line when the report level takes its kind: `console.error` as an `error` event (type
   * `ConsoleError`), `console.warn` as a `warning` event, any other line as a `log` event. Once per type and
   * masked message per session.
   */
  reportLog(kind: ConsoleKind, message: string, stack: string): void {
    const needed = kind === "error" ? reportRank.errors : kind === "warn" ? reportRank.warnings : reportRank.logs
    if (reportRank[this.config.reportLevel] < needed || !this.open || !this.collecting) return
    if (kind === "error") this.queueFault("error", "ConsoleError", message, stack, this.errors, true, [])
    else if (kind === "warn") this.queueFault("warning", "Warning", message, stack, this.warnings, true, [])
    else this.queueFault("log", "Log", message, stack, this.logs, true, [])
  }

  /**
   * Records the player's answer. It is stored, so later page loads and the game's other tabs keep it. In full
   * mode `true` gives the install a new id: the events held since the page opened are queued under it, the open
   * session goes on, and `first_launch` follows. After an earlier `false` it starts a new session as a new
   * install. `false` drops the held events, or the id with every queued event and the open session after an
   * earlier `true`, sends nothing (no `session_end`) and stops collecting. In anonymous mode the answer is stored
   * and changes nothing sent. Repeating the current answer does nothing, and so does any answer while the
   * player has opted out.
   */
  setConsent(granted: boolean): void {
    const answer: HintDotConsent = granted ? "granted" : "denied"
    if (!this.open || this.state.optedOut || this.state.consent === answer) return
    const now = this.host.clock.now()
    if (this.config.mode === "anonymous") {
      this.state.consent = answer
      this.store.saveAnswers(this.state)
      return
    }
    if (!granted) {
      /* Refused or withdrawn: nothing held or queued leaves the device, and nothing more is collected. */
      this.stopCollecting()
      this.queue.clear()
      this.state = { ...freshState(), consent: "denied", version: this.state.version, build: this.state.build }
      this.store.saveAnswers(this.state)
      this.store.save(this.state)
      return
    }
    const waited = this.state.consent === "unknown"
    this.state.consent = "granted"
    this.state.installId = uuidV7(now, this.host.random)
    this.state.anonId = null
    this.state.anonWeek = null
    this.state.firstLaunchSent = false
    this.state.sessionCount = 0
    this.store.saveAnswers(this.state)
    if (!waited) {
      /* Collecting stopped at the "no": this is a new install from now on. */
      this.begin(now)
      return
    }
    /* The session goes on: ending it here would read as the player quitting at the dialog. */
    this.release()
    this.trackLocked("first_launch", {}, now)
    this.state.firstLaunchSent = true
    this.saveSession(now)
    this.dispatcher.flush()
  }

  /**
   * The player's "do not count me", for a settings or privacy screen rather than the consent dialog: the
   * objection anonymous mode must allow. `true` deletes the held events, the queue, the install id, the
   * consent answer and the open session without a `session_end`, and stops all collection, on later loads
   * too. `false` starts again with a new session, as on a first load with no answer. Repeating does nothing.
   */
  setOptOut(optedOut: boolean): void {
    if (!this.open || this.state.optedOut === optedOut) return
    if (optedOut) {
      this.stopCollecting()
      this.queue.clear()
      this.state = { ...freshState(), optedOut: true, version: this.state.version, build: this.state.build }
      this.store.saveAnswers(this.state)
      this.store.save(this.state)
      return
    }
    this.state.optedOut = false
    /* Saved here: in full mode begin writes nothing until the player answers. */
    this.store.saveAnswers(this.state)
    this.store.save(this.state)
    this.begin(this.host.clock.now())
  }

  /**
   * Another tab of the game wrote the shared state. An opt-out or a "no" there stops this tab too, without
   * clearing again. A "yes" there while this tab waits queues this tab's held events under the install id it
   * made. An opt-in or a "yes" after a "no" there starts a session here. Otherwise the level counts and the
   * session count are taken as the larger of the two, except that counts of another data epoch than the stored
   * one give way to the stored: that tab heard of a deletion of the app's data.
   */
  syncState(): void {
    if (!this.open) return
    const stored = this.store.load()
    const was = this.state
    const wasCollecting = this.collecting
    const nowCollecting = !stored.optedOut && !(this.config.mode === "full" && stored.consent === "denied")
    if (wasCollecting && !nowCollecting) {
      this.stopCollecting()
      this.queue.clear()
      this.forget(stored)
      return
    }
    if (!wasCollecting && nowCollecting) {
      this.state = stored
      this.begin(this.host.clock.now())
      return
    }
    if (this.config.mode === "full" && was.consent === "unknown" && stored.consent === "granted" && stored.installId) {
      this.state = stored
      this.release()
      this.saveSession(this.host.clock.now())
      this.dispatcher.flush()
      return
    }
    if (!nowCollecting) {
      this.forget(stored)
      return
    }
    if (stored.dataEpoch !== null && this.state.dataEpoch !== null && stored.dataEpoch !== this.state.dataEpoch) {
      /* The other tab heard of a deletion of the app's data and cleared the counts: they are not merged back. */
      this.state.levels = stored.levels
    } else for (const [level, count] of Object.entries(stored.levels)) {
      const mine = this.state.levels[level]
      this.state.levels[level] = mine
        ? { starts: Math.max(mine.starts, count.starts), passes: Math.max(mine.passes, count.passes) }
        : count
    }
    if (stored.dataEpoch !== null) this.state.dataEpoch = stored.dataEpoch
    this.state.sessionCount = Math.max(this.state.sessionCount, stored.sessionCount)
    this.state.firstLaunchSent = this.state.firstLaunchSent || stored.firstLaunchSent
    if (stored.anonId && stored.anonWeek && (!this.state.anonWeek || stored.anonWeek >= this.state.anonWeek)) {
      this.state.anonId = stored.anonId
      this.state.anonWeek = stored.anonWeek
    }
  }

  /**
   * The periodic tick: times the session out after 30 minutes of inactivity, saves it every 10 seconds, sends
   * a `heartbeat` when the active session queued nothing for 30 seconds and the device is online, writes the
   * buffered events and sends when a send is due. Resolves when a started send is answered.
   */
  async tick(): Promise<void> {
    if (!this.open || !this.collecting) return
    const now = this.host.clock.now()
    const quietSince = this.tracker.advance(now)
    if (quietSince !== null) this.endSession("timeout", quietSince)
    if (this.tracker.current && now - this.lastSave >= SAVE_INTERVAL_MS) this.saveSession(now)
    /* Offline, a heartbeat would only arrive late, when it says nothing about now. */
    if (this.tracker.active && this.tracker.current && now - this.lastEmit >= HEARTBEAT_INTERVAL_MS
      && this.host.isOnline()) {
      this.heartbeat(true, now)
    }
    if (!this.waiting) this.queue.persist()
    await this.dispatcher.tick()
  }

  /**
   * Counts one rendered frame of the open session. Does nothing when frame counting is off. A frame while the
   * game is unfocused, hidden or loading leaves its second out.
   */
  frame(): void {
    if (!this.config.collectFps || !this.open || !this.collecting || !this.tracker.current) return
    this.frameStats.frame(this.host.clock.now(), this.tracker.active && !this.loading)
  }

  /**
   * Marks a load the game blocks on: `true` before it, `false` after it. The seconds with any loading in them
   * are left out of the frame rate. Optional.
   */
  setLoading(loading: boolean): void {
    if (this.loading !== loading) {
      this.loading = loading
      this.frameStats.spoil()
    }
  }

  /** The game's quality level by name, sent on `session_end` beside the frame rate. Empty sends none. */
  setQuality(name: string | null | undefined): void {
    this.quality = name ? cut(String(name), EventRules.maxValueLength) : null
  }

  /**
   * The page gained or lost focus. Losing it queues a `heartbeat` with `focused: false`, saves the session and
   * sends at once. Regaining it after 30 minutes ends the old session and starts a new one.
   */
  onFocus(focused: boolean): Promise<void> {
    return this.activity((now) => this.tracker.setFocus(focused, now))
  }

  /** The tab was hidden (`true`) or shown again: as {@link onFocus}, with hiding as losing focus. */
  onPause(paused: boolean): Promise<void> {
    return this.activity((now) => this.tracker.setPause(paused, now))
  }

  /** Makes the next {@link tick} send without waiting for the interval. */
  flush(): void {
    this.dispatcher.flush()
  }

  /**
   * The page is going away: queues `session_end` (`reason: quit`), writes the queue and starts one last send
   * at once, without waiting for another tab (a request started now outlives the page). Later calls are
   * ignored.
   */
  quit(): void {
    if (!this.started || this.closed) return
    this.closed = true
    if (this.collecting && this.tracker.current) {
      const now = this.host.clock.now()
      const quietSince = this.tracker.advance(now)
      this.endSession(quietSince !== null ? "timeout" : "quit", quietSince ?? now)
    }
    if (!this.waiting) this.queue.persist()
    if (this.collecting && !this.waiting) void this.dispatcher.exit()
    this.dispatcher.close()
  }

  /* Full mode collects nothing after a "no". */
  private get collecting(): boolean {
    return !this.state.optedOut && !(this.config.mode === "full" && this.state.consent === "denied")
  }

  /* Full mode before the answer: events stay in memory, nothing reaches the storage or the network. */
  private get waiting(): boolean {
    return this.config.mode === "full" && this.state.consent === "unknown"
  }

  private get open(): boolean {
    return this.started && !this.closed
  }

  /* Ends this tab's collecting: no session_end, nothing held. The caller clears the queue and the state. */
  private stopCollecting(): void {
    const ended = this.tracker.end()
    if (ended) this.store.saveSession(this.host.tabId, null)
    this.held = []
    this.heldFullWarned = false
    this.dispatcher.reset()
  }

  /*
   * Takes `stored`, which collects nothing (a "no" in full mode, an opt-out), as the state without what the
   * answer deleted. A tab that had not yet heard of the answer may have written its counts and ids back since:
   * they are deleted again.
   */
  private forget(stored: SdkState): void {
    this.state = { ...freshState(), consent: stored.consent, optedOut: stored.optedOut, version: stored.version, build: stored.build }
    const left = stored.installId || stored.anonId || stored.sessionCount > 0 || stored.firstLaunchSent
      || Object.keys(stored.levels).length > 0 || stored.dataEpoch !== null
    if (left) this.store.save(this.state)
  }

  private save(): void {
    if (!this.waiting) this.store.save(this.state)
  }

  private async activity(change: (now: number) => number | null): Promise<void> {
    if (!this.open || !this.collecting) return
    const now = this.host.clock.now()
    const wasActive = this.tracker.active
    const quietSince = change(now)
    this.frameStats.spoil()
    if (quietSince !== null) this.endSession("timeout", quietSince)
    const leaving = !this.tracker.active
    if (this.tracker.active && !this.tracker.current) {
      this.startSession(now)
    } else if (leaving && this.tracker.current) {
      /* Once per step away: losing focus and then hiding the tab is one absence. */
      if (wasActive) this.heartbeat(false, now)
      this.saveSession(now)
    } else if (this.tracker.active && !wasActive) {
      /* Back: say so now rather than at the next interval. */
      this.heartbeat(true, now)
    }
    if (leaving) {
      /* A hidden tab runs no frames and its timers slow to once a minute: send now. */
      if (!this.waiting) this.queue.persist()
      this.dispatcher.flush()
      await this.dispatcher.tick()
    }
  }

  private begin(now: number): void {
    this.startSession(now)
    if (this.state.installId && !this.state.firstLaunchSent) {
      this.trackLocked("first_launch", {}, now)
      this.state.firstLaunchSent = true
    }
    const changed = this.state.version !== null && (this.state.version !== this.config.appVersion
      || (!!this.state.build && !!this.config.build && this.state.build !== this.config.build))
    if (changed) this.trackLocked("app_update", { previous_version: this.state.version }, now)
    this.state.version = this.config.appVersion
    /* An unknown build keeps the last known one, so a run without one is no update. */
    if (this.config.build) this.state.build = this.config.build
    this.save()
    this.dispatcher.flush()
  }

  /* Queues the events held before the answer under the install id, one install session per session among them. */
  private release(): void {
    this.info(`The player said yes: ${this.held.length} held event(s) queued under the install id.`)
    let lastSession: string | null = null
    for (const e of this.held) {
      if (e.sessionId !== lastSession) {
        this.state.sessionCount++
        lastSession = e.sessionId
      }
      e.installId = this.state.installId
      e.anonId = null
      e.sessionNum = this.state.sessionCount
      this.queue.append(eventJson(e))
    }
    this.held = []
    this.heldFullWarned = false
  }

  /* A game event proves play: a browser that reported a focus loss may never report the return. */
  private wake(now: number): void {
    if (this.tracker.active) return
    const quietSince = this.tracker.resume(now)
    if (quietSince !== null) this.endSession("timeout", quietSince)
    if (this.tracker.current) this.heartbeat(true, now)
  }

  /*
   * Whether an outcome closes an open start, by the server's rule: the session's previous level event is a start
   * of the same level. An outcome that does not is warned about, since the server counts no win or fail for it.
   */
  private closeLevel(name: string, props: Props): boolean {
    const key = levelKey(props)
    if (name === LEVEL_START) {
      this.openLevel = key
      return false
    }
    const closes = this.openLevel === key
    this.openLevel = null
    if (!closes) {
      this.log.warn(`Event '${name}' of level '${key}' has no open '${LEVEL_START}' of that level in this session: the server counts no outcome for it.`)
    }
    return closes
  }

  /*
   * Adds the install's counts of the event's level, so the server reads replays and attempts to a first pass
   * off each event. Skipped without a level, without room under the property cap, and past the level cap. True
   * when the counts were added.
   */
  private countLevel(name: string, props: Props, closes: boolean): boolean {
    if (props.level === undefined || props.level === null) return false
    const room = EventRules.maxProps - Object.keys(props).length + (ATTEMPT_PROP in props ? 1 : 0)
      + (PASSES_PROP in props ? 1 : 0)
    if (room < 2) {
      this.log.warn(`Event '${name}' has no room for the SDK's '${ATTEMPT_PROP}' and '${PASSES_PROP}': it is sent without them.`)
      return false
    }
    const key = levelKey(props)
    let count = Object.prototype.hasOwnProperty.call(this.state.levels, key) ? this.state.levels[key] : undefined
    if (!count) {
      if (Object.keys(this.state.levels).length >= MAX_COUNTED_LEVELS) {
        if (!this.levelsFullWarned) {
          this.log.warn(`${MAX_COUNTED_LEVELS} levels are counted: events of further levels are sent without '${ATTEMPT_PROP}' and '${PASSES_PROP}'.`)
          this.levelsFullWarned = true
        }
        return false
      }
      count = { starts: 0, passes: 0 }
      this.state.levels[key] = count
    }
    if (name === LEVEL_START) count.starts++
    props[ATTEMPT_PROP] = count.starts
    props[PASSES_PROP] = count.passes
    if (name === LEVEL_COMPLETE && closes) count.passes++
    this.save()
    return true
  }

  /*
   * The server named the app's data epoch. Another than the kept one means the app's data was deleted there, so
   * the level counts start again, as for a new install. The first one an install learns is only kept: whether a
   * deletion came before cannot be told.
   */
  private onDataEpoch(epoch: number): void {
    if (this.state.dataEpoch === epoch) return
    if (this.state.dataEpoch !== null && Object.keys(this.state.levels).length > 0) {
      this.state.levels = {}
      this.levelsFullWarned = false
      this.info("The app's data was deleted on the server: the level counts start again.")
    }
    this.state.dataEpoch = epoch
    this.save()
  }

  private queueFault(name: string, type: string, message: string, stack: string, filter: ErrorFilter,
    logged: boolean, fallbackFrames: StackFrame[]): void {
    const now = this.host.clock.now()
    /* A session that timed out ends first, so the new one's filters count the error afresh. */
    this.ensureSession(now)
    const cleanMessage = cut(noQuery(shortLines(String(message ?? ""))), EventRules.maxValueLength)
    const cleanType = cut(String(type ?? ""), EventRules.maxValueLength)
    let text = ""
    let frames = fallbackFrames
    if (stack) {
      const parsed = parseStack(String(stack), cleanType, String(message ?? ""), this.host.pageUrl())
      text = cut(parsed.text, EventRules.maxStackLength)
      frames = parsed.frames
    }
    if (onlyExtensions(frames)) return
    if (!(logged ? filter.admitLogged(cleanType, cleanMessage) : filter.admit(cleanType, cleanMessage, frames))) return
    this.trackLocked(name, { message: cleanMessage, type: cleanType }, now, text, frames)
  }

  /*
   * The open session's keep-alive, with its engaged time so far: a session whose end never arrives (the
   * player closed the tab and never came back) has its time up to the last one. `focused` false marks the
   * player stepping away. Sent with the next tick, not at the next interval.
   */
  private heartbeat(focused: boolean, now: number): void {
    const current = this.tracker.current
    if (!current) return
    this.emit(HEARTBEAT, { focused, engaged_ms: current.engagedMs }, now, current.id, this.tracker.nextSeq())
    this.dispatcher.flush()
  }

  private trackLocked(name: string, props: Props, now: number, stack = "", frames: StackFrame[] = [],
    dataEpoch: number | null = null): void {
    this.ensureSession(now)
    const current = this.tracker.current!
    this.emit(name, props, now, current.id, this.tracker.nextSeq(), stack, frames, dataEpoch)
  }

  private ensureSession(now: number): void {
    const quietSince = this.tracker.advance(now)
    if (quietSince !== null) this.endSession("timeout", quietSince)
    if (!this.tracker.current) this.startSession(now)
  }

  private startSession(now: number): void {
    this.tracker.begin(uuidV7(now, this.host.random), now)
    this.openLevel = null
    this.errors.reset()
    this.warnings.reset()
    this.logs.reset()
    this.frameStats.reset()
    const device = this.readDevice()
    if (this.state.installId) this.state.sessionCount++
    const check = checkEvent("session_start", device)
    if (check.problem) this.log.warn(check.problem)
    this.startDevice = new Set(Object.keys(check.props ?? {}))
    const current = this.tracker.current!
    this.emit("session_start", check.props ?? {}, now, current.id, this.tracker.nextSeq())
    this.saveSession(now)
  }

  private readDevice(): Record<string, unknown> {
    try {
      return { ...this.host.deviceProps() }
    } catch (e) {
      this.log.warn(`Could not read the device properties: ${String(e)}`)
      return {}
    }
  }

  /*
   * The device properties the platform answered only after session_start (a browser's client hints), for
   * session_end: the server keeps the session's largest value of each.
   */
  private lateDevice(): Props {
    const sent = this.startDevice
    this.startDevice = null
    if (!sent) return {}
    const late: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(this.readDevice())) {
      if (!sent.has(key)) late[key] = value
    }
    if (Object.keys(late).length === 0) return {}
    const check = checkEvent("session_end", late)
    if (check.problem) this.log.warn(check.problem)
    return check.props ?? {}
  }

  private endSession(reason: string, at: number): void {
    const ended = this.tracker.end()
    if (!ended) return
    this.withFrames(ended)
    const props = { ...sessionEndProps(ended, at, reason), ...this.lateDevice() }
    this.emit("session_end", props, at, ended.id, ended.nextSeq)
    if (!this.waiting) this.store.saveSession(this.host.tabId, null)
    this.save()
  }

  private saveSession(now: number): void {
    const open = this.tracker.current
    if (open) this.withFrames(open)
    if (!this.waiting) this.store.saveSession(this.host.tabId, open)
    this.save()
    this.lastSave = now
  }

  private withFrames(session: SessionSnapshot): void {
    if (this.config.collectFps) session.frameSeconds = this.frameStats.histogram()
    if (this.quality) session.quality = this.quality
    session.owner = this.owner()
  }

  /* The install id and session number events carry now. */
  private owner(): SessionOwner {
    return { installId: this.state.installId, sessionNum: this.state.installId ? this.state.sessionCount : 0 }
  }

  private emit(name: string, props: Props, at: number, sessionId: string, seq: number, stack = "",
    frames: StackFrame[] = [], dataEpoch: number | null = null, owner: SessionOwner = this.owner()): void {
    const e: HintDotEvent = {
      eventId: uuidV7(this.host.clock.now(), this.host.random),
      name,
      clientTime: at,
      installId: owner.installId,
      anonId: owner.installId ? null : this.anonIdFor(at),
      sessionId,
      seq,
      appVersion: this.config.appVersion,
      platform: this.config.platform,
      engine: this.config.engine,
      engineVersion: this.config.engineVersion,
      sessionNum: owner.sessionNum,
      props,
      stack,
      frames,
      dataEpoch,
    }
    this.lastEmit = this.host.clock.now()
    if (this.waiting) {
      this.hold(e)
      return
    }
    this.queue.append(eventJson(e))
    this.info(`Queued "${name}".`)
  }

  private hold(e: HintDotEvent): void {
    if (!EventQueue.isEssential(e.name) && this.held.length >= MAX_HELD) {
      if (!this.heldFullWarned) {
        this.log.warn(`No consent answer yet and ${MAX_HELD} events held: later ones are dropped until the player answers.`)
        this.heldFullWarned = true
      }
      return
    }
    this.held.push(e)
    this.info(`Held "${e.name}" until the player answers.`)
  }

  /*
   * The anonymous id for an event at `at`. Null with an install id. A new id at the start of each UTC week (the
   * period of the server's anonymisation salt), never for an older week: a clock set back keeps the current id.
   */
  private anonIdFor(at: number): string | null {
    if (this.state.installId || this.waiting) return null
    const week = anonymousWeekOf(at)
    if (!this.state.anonId || week > (this.state.anonWeek ?? "")) {
      this.state.anonId = uuidV7(this.host.clock.now(), this.host.random)
      this.state.anonWeek = week
      this.store.save(this.state)
    }
    return this.state.anonId
  }

  private info(message: string): void {
    if (this.config.verboseLog) this.log.info(message)
  }
}

/* The level a level event names, as text. Empty without one, as the server reads a missing property. */
function levelKey(props: Props): string {
  const raw = props.level
  return raw === undefined || raw === null ? "" : String(raw)
}

/*
 * duration_ms spans session_start to session_end. engaged_ms is the part the game was active. The frame rate
 * and quality level are the session's as last counted or saved.
 */
function sessionEndProps(ended: SessionSnapshot, at: number, reason: string): Props {
  const duration = Math.max(0, Math.round(at - ended.startedAt))
  const props: Props = {
    duration_ms: duration,
    engaged_ms: Math.min(ended.engagedMs, duration),
    reason,
  }
  addFrameProps(ended.frameSeconds, props)
  if (ended.quality) props.quality = ended.quality
  return props
}
