import { reportRank, type ClientConfig, type ClientHost } from "./config"
import { Dispatcher, type SendState } from "./dispatcher"
import { ErrorFilter, type StackFrame } from "./errors"
import { eventJson, type HintDotEvent } from "./event"
import { FeedbackRules, LogTail, admitFeedback, feedbackProps, feedbackText, isCategory, type FeedbackCategory } from "./feedback"
import { FrameStats, addFrameProps } from "./frames"
import { START_BEGAN, START_READY, addStartProps, readyAt, type GameStart } from "./gameStart"
import type { Log } from "./host"
import { anonymousWeekOf, keyHash, uuidV7 } from "./ids"
import { EventQueue } from "./queue"
import { EventRules, checkEvent, cut, type Props } from "./rules"
import { AttachmentUploads, MEGABYTE } from "./attachmentUploads"
import { cleanSaveName, saveBytes, savedAtOf, type CapturedSave, type HintDotSave, type HintDotSaveProvider } from "./save"
import { screenshotProblem } from "./screenshot"
import { SESSION_TIMEOUT_MS, SessionTracker, type SessionOwner, type SessionSnapshot } from "./session"
import { noQuery, onlyExtensions, parseStack, shortLines } from "./stack"
import { StateStore, freshState, type HintDotConsent, type SdkState } from "./state"

/** What the SDK holds and how sending goes, for a developer's debug overlay. */
export interface HintDotStatus {
  /** Events stored or buffered, waiting to be sent. */
  queued: number
  /** The last send attempt, a running backoff and a stop. */
  sending: SendState
  /** Feedback screenshots waiting to be uploaded. */
  screenshots: number
  /** Feedback save files waiting to be uploaded. */
  saves: number
}

/** The kind of a console line, for {@link HintDotClient.reportLog}. */
export type ConsoleKind = "error" | "warn" | "log"

/** The ingestion path under the endpoint. */
export const INGEST_PATH = "/v1/events"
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
/** The most distinct levels the SDK counts. */
export const MAX_COUNTED_LEVELS = 1000

export const LEVEL_START = "level_start"
export const LEVEL_COMPLETE = "level_complete"
export const LEVEL_FAIL = "level_fail"
export const HEARTBEAT = "heartbeat"
/* How often an error came again in its session (queueRepeats): kept by the server apart from the game's events. */
const ERROR_REPEAT = "error_repeat"
/* How often it is sent while errors go on. A tab closed without a word loses at most this much of the count. */
const REPEAT_INTERVAL_MS = 60_000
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
 * Full mode collects nothing until the player answers {@link setConsent}: events before the answer are dropped,
 * nothing is kept in memory, stored or sent. `true` makes a new install id and starts a session with it. `false`
 * deletes the id and its queue after an earlier `true`, and stops collecting.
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
  private readonly screenshots: AttachmentUploads
  /* The picture keepScreenshot took for the next message, null when none. */
  private keptScreenshot: Uint8Array | null = null
  /* The game's save provider (setFeedbackSaveProvider), null when none. */
  private saveProvider: HintDotSaveProvider | null = null
  /* The save captureFeedbackSave took for the next message, resolving once compressed; null when none. */
  private keptSave: Promise<CapturedSave | null> | null = null
  /* Tells the game that nobody needs the kept save any more, null when there is none. */
  private keptSaveStop: AbortController | null = null
  private readonly tracker = new SessionTracker()
  private readonly errors = new ErrorFilter()
  /* Warnings and other console lines have caps of their own, so they never crowd out the errors. */
  private readonly warnings = new ErrorFilter()
  private readonly logs = new ErrorFilter()
  private readonly frameStats = new FrameStats()
  private levelsFullWarned = false
  /* The level of the session's open start, null when its last level event was an outcome or none was sent. */
  private openLevel: string | null = null
  private state: SdkState = freshState()
  private started = false
  private closed = false
  private lastSave = 0
  private lastEmit = 0
  private lastRepeats = 0
  private loading = false
  private quality: string | null = null
  /*
   * How the game started, held while the first session of the page is open. Null in every other session, and on a page
   * whose player had not allowed collecting when it began: nothing from before a yes is kept.
   */
  private gameStart: GameStart | null = null
  /* The device keys the open session's session_start carried: null for a session this page did not start. */
  private startDevice: ReadonlySet<string> | null = null
  private readonly logTail = new LogTail()
  /* When this page's last messages were sent, for FeedbackRules.maxPerMinute. */
  private readonly feedbackSent: number[] = []
  private feedbackLimitWarned = false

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
    const endpoint = config.endpoint.replace(/\/+$/, "")
    this.screenshots = new AttachmentUploads(endpoint, config.apiKey, host.transport, host.files, host.clock,
      host.isOnline, this.log, host.random, (message) => this.info(message),
      config.maxFeedbackFilesMb * MEGABYTE)
    this.dispatcher = new Dispatcher(this.queue, host.transport, host.clock, host.isOnline, host.lock, this.log,
      host.random, {
        url: endpoint + INGEST_PATH,
        apiKey: config.apiKey,
        sdk: config.sdk,
        intervalMs: config.debug ? DEBUG_SEND_INTERVAL_MS : SEND_INTERVAL_MS,
        verbose: config.verboseLog,
        dataEpoch: (epoch) => this.onDataEpoch(epoch),
        dataEpochChanged: (epoch, refused) => this.onDataEpochChanged(epoch, refused),
        knownDataEpoch: () => (this.collecting ? this.state.dataEpoch : null),
        stored: (lines, refused) => this.screenshots.stored(lines, refused),
        dropped: (lines) => this.screenshots.dropped(lines),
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

  /** What is queued and how sending goes. Reads the storage: a few times a second at most. */
  status(): HintDotStatus {
    return {
      queued: this.queue.count(),
      sending: this.dispatcher.state,
      screenshots: this.screenshots.screenshotCount,
      saves: this.screenshots.saveCount,
    }
  }

  /** Loads the stored state and, unless nothing is collected, starts a session. Idempotent. */
  start(): void {
    if (this.started) return
    this.started = true
    this.state = this.store.load()
    void this.screenshots.load()
    if (!this.collecting) {
      this.queue.clear()
      this.screenshots.clear()
      this.dropSave()
      this.forget(this.state)
      return
    }
    if (this.config.collectStartup) this.gameStart = { stage: START_BEGAN, readyMs: null }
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
      const why = this.state.optedOut ? "the player opted out." : this.waiting ? "the player has not answered yet." : "the player said no."
      this.info(`Dropped "${String(name)}": ${why}`)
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
   * Sends a message the player wrote in the game's own form, with the category the player picked. It goes with the
   * next tick, without waiting for the send interval: a player often leaves right after writing.
   *
   * With the player's consent, or in anonymous mode, it is an event of the open session like any other: it carries
   * the install id or the anonymous id, the session and the next number in it, and waits in the stored queue while
   * offline. Without consent (full mode before the answer, after a "no", after an opt-out) it is still sent, because
   * the player asked to send it, but as the message alone: no install id, anonymous id, session or session number,
   * and nothing else is collected because of it. Such a message is held in memory only, never stored, and a failed
   * send is tried again while the page lives.
   *
   * `attachDetails` is the player's answer to the form's "Attach technical details" check, off unless the player
   * ticks it. On, the message carries the game's last console lines ({@link addLogLine}), every absolute path cut to
   * its file name. Without consent it also adds the game's version, platform and engine.
   *
   * `attachScreenshot` sends the picture {@link keepScreenshot} took with the message, in a request of its own once the
   * server stored the message: when the player chose to attach it. Every call drops the kept picture, sent or not.
   * Without consent the picture lives in memory only, as the message does.
   *
   * `attachSave` sends the save {@link captureFeedbackSave} took, after the message, when the player chose to attach
   * it. The message never waits for it: a save still compressing follows once it is ready. Every call drops the kept
   * save, sent or not.
   *
   * Checked here, each with a warning: a text that is not a string, empty or blank is not sent, one over 4,096
   * characters is sent cut, a category other than `bug`, `idea` or `other` is left out, properties that break the rules are
   * left out, and more than 5 messages a minute are dropped. A picture the server would refuse is not sent, and the
   * message still goes.
   */
  sendFeedback(text: unknown, category?: unknown, props?: unknown, attachDetails = false, attachScreenshot = false,
    attachSave = false): void {
    if (!this.open) return
    let screenshot = this.keptScreenshot
    this.keptScreenshot = null
    const save = attachSave ? this.keptSave : null
    if (!attachSave) this.dropSave()
    this.keptSave = null
    this.keptSaveStop = null
    if (!attachScreenshot) screenshot = null
    else if (screenshot) {
      const refused = screenshotProblem(screenshot)
      if (refused) {
        this.log.warn(refused)
        screenshot = null
      }
    }
    const message = feedbackText(text)
    if (!message) {
      this.log.warn("A feedback message without text is not sent.")
      return
    }
    if (message.cut) this.log.warn(`A feedback message is longer than ${FeedbackRules.maxTextLength} characters: it is sent cut.`)
    let kind: FeedbackCategory | null = null
    if (isCategory(category)) kind = category ?? null
    else this.log.warn(`Feedback category '${String(category)}' is not one of 'bug', 'idea' and 'other': the message is sent without a category.`)
    const now = this.host.clock.now()
    if (!admitFeedback(this.feedbackSent, now)) {
      if (!this.feedbackLimitWarned) this.log.warn(`More than ${FeedbackRules.maxPerMinute} feedback messages in a minute: further ones are dropped.`)
      this.feedbackLimitWarned = true
      return
    }
    this.feedbackLimitWarned = false
    const clean = feedbackProps(kind, props)
    if (clean.problem) this.log.warn(clean.problem)
    const log = attachDetails ? this.logTail.text() : ""
    let eventId: string
    if (this.collecting) {
      this.wake(now)
      this.ensureSession(now)
      const current = this.tracker.current!
      eventId = this.emit(FeedbackRules.eventName, clean.props, now, current.id, this.tracker.nextSeq(), "", [], null,
        this.owner(), { log, text: message.text })
    } else {
      eventId = uuidV7(now, this.host.random)
      this.dispatcher.hold(eventJson({
        eventId,
        name: FeedbackRules.eventName,
        clientTime: now,
        installId: null,
        anonId: null,
        sessionId: null,
        seq: 0,
        appVersion: attachDetails ? this.config.appVersion : null,
        platform: attachDetails ? this.config.platform : null,
        engine: attachDetails ? this.config.engine : "",
        engineVersion: attachDetails ? this.config.engineVersion : "",
        sessionNum: 0,
        props: clean.props,
        stack: "",
        frames: [],
        log,
        text: message.text,
      }))
      this.info("A feedback message is waiting to be sent (in memory only: the player gave no consent).")
    }
    /* Without consent the message lives in memory only, and so does its picture. */
    if (screenshot) this.screenshots.addScreenshot(eventId, screenshot, this.collecting)
    if (save) this.screenshots.addSave(eventId, save, this.collecting)
    this.dispatcher.flush()
  }

  /**
   * Registers the game's save provider, which {@link captureFeedbackSave} calls: it returns the save to attach to a
   * feedback message, or null when there is none now. It may return a promise, for a save that takes time
   * ({@link HintDotSaveProvider}). Null removes the provider.
   */
  setFeedbackSaveProvider(provider: HintDotSaveProvider | null): void {
    this.saveProvider = typeof provider === "function" ? provider : null
  }

  /**
   * Takes the player's save for the next {@link sendFeedback} with `attachSave`, at the moment the player decided to
   * report: by the time they send, a checkpoint may have been written over. Calls the provider now, copies its data,
   * and compresses it with gzip off the game's frame. A new capture replaces the kept one. Kept in memory until the
   * send. Resolves with the size after compression, or -1 when there is none: no provider, a provider that throws or
   * returns data of another type, or no gzip in this browser, each with a warning. A
   * provider that returns null resolves -1 with no warning. Never rejects.
   */
  captureFeedbackSave(): Promise<number> {
    if (!this.open) return Promise.resolve(-1)
    this.dropSave()
    const stop = typeof AbortController === "function" ? new AbortController() : null
    const provider = this.saveProvider
    const now = this.host.clock.now()
    let given: HintDotSave | null | undefined | Promise<HintDotSave | null | undefined>
    if (!provider) {
      this.log.warn("No feedback save provider is set (setFeedbackSaveProvider): no save was captured.")
      given = null
    } else {
      try {
        given = provider(stop?.signal)
      } catch (e) {
        this.log.warn(`The feedback save provider failed: no save was captured (${e instanceof Error ? e.message : String(e)}).`)
        given = null
      }
    }
    const captured = this.compressSave(given, now, stop?.signal)
    this.keptSave = captured
    this.keptSaveStop = stop
    return captured.then((save) => (save ? save.gzip.length : -1))
  }

  /**
   * Drops the picture and the save kept for the next {@link sendFeedback}: the player closed the form without sending.
   * A save the game is still making is told to stop. A message already sent keeps its files.
   */
  discardFeedback(): void {
    this.keptScreenshot = null
    this.dropSave()
  }

  private dropSave(): void {
    this.keptSaveStop?.abort()
    this.keptSaveStop = null
    this.keptSave = null
  }

  /* The provider's save copied and compressed, null with a warning when it cannot be. Never rejects. */
  private async compressSave(given: HintDotSave | null | undefined | Promise<HintDotSave | null | undefined>,
    now: number, stop?: AbortSignal): Promise<CapturedSave | null> {
    try {
      /* Copied before any await: the game may change its buffer once the provider returned. */
      const sync = given instanceof Promise ? null : given
      let bytes = sync ? saveBytes(sync.data) : null
      const save = given instanceof Promise ? await given : sync
      if (!save) return null
      bytes ??= saveBytes(save.data)
      if (!bytes) {
        this.log.warn("The feedback save provider returned data that is not a string, an ArrayBuffer or a Uint8Array: no save was captured.")
        return null
      }
      const gzip = this.host.gzip
      if (!gzip) {
        this.log.warn("This browser cannot compress a feedback save file (no CompressionStream): no save was captured.")
        return null
      }
      const compressed = await gzip(bytes)
      return { gzip: compressed, name: cleanSaveName(save.name), savedAt: savedAtOf(save.savedAt, now) }
    } catch (e) {
      /* The game stopped making a save nobody needs: no failure. */
      if (stop?.aborted) return null
      this.log.warn(`A feedback save file could not be read or compressed: it is not sent (${e instanceof Error ? e.message : String(e)}).`)
      return null
    }
  }

  /**
   * Keeps `jpeg`, the picture the browser layer took when the player opened the feedback form, for the next
   * {@link sendFeedback} with `attachScreenshot`. A new picture replaces the kept one, and null drops it (a capture
   * that failed). Kept in memory only until that call. Not copied: do not change it afterwards.
   */
  keepScreenshot(jpeg: Uint8Array | null): void {
    this.keptScreenshot = jpeg
  }

  /**
   * Keeps one console line in memory for a message that attaches it ({@link sendFeedback}): the last 4,096
   * characters, every absolute path cut to its file name. Never stored or sent otherwise. The browser layer feeds
   * every console line, whatever the report level sends as events.
   */
  addLogLine(line: string): void {
    this.logTail.add(line)
  }

  /**
   * Records the player's answer. It is stored, so later page loads and the game's other tabs keep it. In full
   * mode `true` gives the install a new id and starts its first session, with `session_start` and
   * `first_launch`: nothing from before the answer is sent. After an earlier `false` it is a new install the
   * same way. `false` deletes the id with every queued event and the open session after an earlier `true`,
   * sends nothing (no `session_end`) and stops collecting. In anonymous mode the answer is stored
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
      /* Refused or withdrawn: nothing queued leaves the device, and nothing more is collected. */
      this.stopCollecting()
      this.queue.clear()
      this.screenshots.clear()
      this.dropSave()
      this.state = { ...freshState(), consent: "denied", version: this.state.version, build: this.state.build }
      this.store.saveAnswers(this.state)
      this.store.save(this.state)
      return
    }
    /* Nothing was collected before the answer or after a "no": the install and its first session start now. */
    this.state.consent = "granted"
    this.state.installId = uuidV7(now, this.host.random)
    this.state.anonId = null
    this.state.anonWeek = null
    this.state.firstLaunchSent = false
    this.state.sessionCount = 0
    this.store.saveAnswers(this.state)
    this.begin(now)
  }

  /**
   * The player's "do not count me", for a settings or privacy screen rather than the consent dialog: the
   * objection anonymous mode must allow. `true` deletes the queue, the install id, the
   * consent answer and the open session without a `session_end`, and stops all collection, on later loads
   * too. `false` starts again with a new session, as on a first load with no answer. Repeating does nothing.
   */
  setOptOut(optedOut: boolean): void {
    if (!this.open || this.state.optedOut === optedOut) return
    if (optedOut) {
      this.stopCollecting()
      this.queue.clear()
      this.screenshots.clear()
      this.dropSave()
      this.state = { ...freshState(), optedOut: true, version: this.state.version, build: this.state.build }
      this.store.saveAnswers(this.state)
      this.store.save(this.state)
      return
    }
    this.state.optedOut = false
    this.store.saveAnswers(this.state)
    this.store.save(this.state)
    if (this.collecting) this.begin(this.host.clock.now())
  }

  /**
   * Another tab of the game wrote the shared state. An opt-out or a "no" there stops this tab too, without
   * clearing again. A "yes" there, before any answer or after a "no", or an opt-in, starts a session here under
   * the install id that tab made. Otherwise the level counts and the
   * session count are taken as the larger of the two, except after another data epoch than this tab's: that tab
   * heard of a deletion of the app's data, so the counts and the first_launch mark it cleared give way to the
   * stored, and this tab's session, whose start went with the data, ends without a session_end.
   */
  syncState(): void {
    if (!this.open) return
    const stored = this.store.load()
    const wasCollecting = this.collecting
    const nowCollecting = !stored.optedOut && !(this.config.mode === "full" && stored.consent !== "granted")
    if (wasCollecting && !nowCollecting) {
      this.stopCollecting()
      this.queue.clear()
      this.screenshots.clear()
      this.dropSave()
      this.forget(stored)
      return
    }
    if (!wasCollecting && nowCollecting) {
      this.state = stored
      this.begin(this.host.clock.now())
      return
    }
    if (!nowCollecting) {
      this.forget(stored)
      return
    }
    if (stored.dataEpoch !== null && this.state.dataEpoch !== null && stored.dataEpoch !== this.state.dataEpoch) {
      /* The other tab heard of a deletion of the app's data and cleared what it held: not merged back. */
      this.state.levels = stored.levels
      this.state.sessionCount = stored.sessionCount
      this.state.firstLaunchSent = stored.firstLaunchSent
      this.dropSession()
    } else {
      for (const [level, count] of Object.entries(stored.levels)) {
        const mine = this.state.levels[level]
        this.state.levels[level] = mine
          ? { starts: Math.max(mine.starts, count.starts), passes: Math.max(mine.passes, count.passes) }
          : count
      }
      this.state.sessionCount = Math.max(this.state.sessionCount, stored.sessionCount)
      this.state.firstLaunchSent = this.state.firstLaunchSent || stored.firstLaunchSent
    }
    if (stored.dataEpoch !== null) this.state.dataEpoch = stored.dataEpoch
    if (stored.anonId && stored.anonWeek && (!this.state.anonWeek || stored.anonWeek >= this.state.anonWeek)) {
      this.state.anonId = stored.anonId
      this.state.anonWeek = stored.anonWeek
    }
  }

  /**
   * The periodic tick: times the session out after 30 minutes of inactivity, saves it every 10 seconds, sends
   * a `heartbeat` when the active session queued nothing for 30 seconds and the device is online, writes the
   * buffered events and sends when a send is due. While nothing is collected it sends only a message held in
   * memory ({@link sendFeedback}). Resolves when a started send is answered.
   */
  async tick(): Promise<void> {
    if (!this.open) return
    /* Not collecting: only a message held in memory (sendFeedback) may go, with its picture. */
    if (!this.collecting) {
      await this.dispatcher.tick(true)
      return this.screenshots.tick()
    }
    const now = this.host.clock.now()
    const quietSince = this.tracker.advance(now)
    if (quietSince !== null) this.endSession("timeout", quietSince)
    /* Played with no session open: the app's data was deleted on the server and its session went with it. */
    if (this.tracker.active && !this.tracker.current) this.startSession(now)
    if (this.tracker.current && now - this.lastSave >= SAVE_INTERVAL_MS) this.saveSession(now)
    if (this.tracker.current && now - this.lastRepeats >= REPEAT_INTERVAL_MS) this.queueRepeats(this.tracker.current.id, now)
    /* Offline, a heartbeat would only arrive late, when it says nothing about now. */
    if (this.tracker.active && this.tracker.current && now - this.lastEmit >= HEARTBEAT_INTERVAL_MS
      && this.host.isOnline()) {
      this.heartbeat(true, now)
    }
    this.queue.persist()
    await this.dispatcher.tick()
    await this.screenshots.tick()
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

  /**
   * The player can play now, usually the menu is up, `ageMs` milliseconds after the page's navigation, null when that
   * is not known. Sent on `session_end` of the session the page began with, and saved at once. Only the first call
   * counts. Ignored in any other session, and on a page that began without the player's permission to collect.
   */
  gameReady(ageMs: number | null): void {
    if (!this.open || !this.collecting || !this.gameStart || !this.tracker.current) return
    if (this.gameStart.stage === START_READY) return
    this.gameStart = readyAt(ageMs)
    this.saveSession(this.host.clock.now())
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
   * at once, without waiting for another tab (a request started now outlives the page). The player's messages
   * waiting in memory go first, also without consent, when nothing else is written or sent. Later calls are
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
    if (this.collecting) {
      this.queue.persist()
      void this.dispatcher.exit()
    } else {
      /* Only the messages the player sent without consent, which live in memory. */
      void this.dispatcher.exit(true)
    }
    this.dispatcher.close()
  }

  /* Full mode collects nothing before the answer or after a "no". */
  private get collecting(): boolean {
    return !this.state.optedOut && !(this.config.mode === "full" && this.state.consent !== "granted")
  }

  /* Full mode before the answer: nothing is kept, stored or sent. */
  private get waiting(): boolean {
    return this.config.mode === "full" && this.state.consent === "unknown"
  }

  private get open(): boolean {
    return this.started && !this.closed
  }

  /* Ends this tab's collecting: no session_end. The caller clears the queue and the state. */
  private stopCollecting(): void {
    const ended = this.tracker.end()
    this.gameStart = null
    if (ended) this.store.saveSession(this.host.tabId, null)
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
    this.store.save(this.state)
  }

  private async activity(change: (now: number) => number | null): Promise<void> {
    if (!this.open) return
    const now = this.host.clock.now()
    if (!this.collecting) {
      /* No session to time: only whether the page is in front, for the session a later yes or opt-in opens. */
      change(now)
      /* A hidden tab's timers slow to once a minute: a message waiting in memory goes now. */
      if (!this.tracker.active) {
        this.dispatcher.flush()
        await this.dispatcher.tick(true)
        await this.screenshots.tick()
      }
      return
    }
    const wasActive = this.tracker.active
    const quietSince = change(now)
    this.frameStats.spoil()
    if (quietSince !== null) this.endSession("timeout", quietSince)
    const leaving = !this.tracker.active
    if (this.tracker.active && !this.tracker.current) {
      this.startSession(now)
    } else if (leaving && this.tracker.current) {
      /* Once per step away: losing focus and then hiding the tab is one absence. */
      if (wasActive) {
        this.queueRepeats(this.tracker.current.id, now)
        this.heartbeat(false, now)
      }
      this.saveSession(now)
    } else if (this.tracker.active && !wasActive) {
      /* Back: say so now rather than at the next interval. */
      this.heartbeat(true, now)
    }
    if (leaving) {
      /* A hidden tab runs no frames and its timers slow to once a minute: send now. */
      this.queue.persist()
      this.dispatcher.flush()
      await this.dispatcher.tick()
    }
  }

  private begin(now: number): void {
    this.startSession(now)
    const newVersion = this.state.version !== null && this.state.version !== this.config.appVersion
    const newBuild = this.state.version !== null
      && !!this.state.build && !!this.config.build && this.state.build !== this.config.build
    if (newVersion || newBuild) {
      this.trackLocked("app_update", { previous_version: this.state.version, changed: newVersion ? "version" : "rebuild" }, now)
    }
    this.state.version = this.config.appVersion
    /* An unknown build keeps the last known one, so a run without one is no update. */
    if (this.config.build) this.state.build = this.config.build
    this.save()
    this.dispatcher.flush()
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
   * what the device keeps because the server had it goes: the level counts, the session count, the first_launch
   * mark and the open session, whose session_start is gone (no session_end, it would be a row with no start). The
   * next session starts at the next tick, event or return to the page, as the install's first. The install id,
   * consent and version stay. The first epoch an install learns is only kept: whether a deletion came before cannot
   * be told. Not collecting, nothing is kept: the answer was to a message sent without consent, or came after a "no"
   * or an opt-out.
   */
  private onDataEpoch(epoch: number): void {
    if (!this.collecting || this.state.dataEpoch === epoch) return
    if (this.state.dataEpoch !== null) this.startAgain()
    this.state.dataEpoch = epoch
    this.save()
  }

  /*
   * The server refused a batch made for the kept data epoch (409 DATA_EPOCH_CHANGED), as the app's data was deleted
   * there, and `refused` holds its lines. Everything queued was made for that data too, so it goes, and the install
   * starts again from the new epoch. The players' messages stay, those of the refused batch first: one may have been
   * written offline after the deletion, and the server, judging each by its time, drops the others. A batch built
   * before the new epoch was kept is refused too: its messages are queued again and nothing else changes.
   */
  private onDataEpochChanged(epoch: number, refused: readonly string[]): void {
    if (!this.collecting) return
    if (this.state.dataEpoch === epoch) {
      for (const line of refused.filter(isMessage)) this.queue.append(line)
      return
    }
    this.startAgain()
    const kept = new Set<string>()
    this.queue.clearKeeping((line) => {
      const id = messageId(line)
      if (id !== null) kept.add(id)
      return id !== null
    }, refused)
    this.screenshots.clearExcept(kept)
    this.state.dataEpoch = epoch
    this.save()
  }

  /* What the device keeps because the server had it goes, as onDataEpoch says. */
  private startAgain(): void {
    this.state.levels = {}
    this.levelsFullWarned = false
    this.state.firstLaunchSent = false
    this.state.sessionCount = 0
    this.dropSession()
    this.info("The app's data was deleted on the server: the next session starts as the install's first.")
  }

  /* Ends the open session without a session_end: its start went with the app's data. */
  private dropSession(): void {
    this.tracker.end()
    this.gameStart = null
    this.store.saveSession(this.host.tabId, null)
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
    const error = logged
      ? filter.admitLogged(cleanType, cleanMessage, now)
      : filter.admit(cleanType, cleanMessage, frames, now)
    if (!error) return
    error.eventId = this.trackLocked(name, { message: cleanMessage, type: cleanType }, now, text, frames)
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

  /*
   * Queues how often each error of the session came again, for those that did since the last time: the total, so a lost
   * event is made good by the next one. It takes no number in the session and does not put the heartbeat off, since the
   * server stores it apart from the session's events and would take the session for silent.
   */
  private queueRepeats(sessionId: string, now: number): void {
    this.lastRepeats = now
    const { installId } = this.owner()
    for (const filter of [this.errors, this.warnings, this.logs]) {
      for (const error of filter.takeRepeats()) {
        this.queue.append(eventJson({
          eventId: uuidV7(now, this.host.random), name: ERROR_REPEAT, clientTime: error.lastAt, installId,
          anonId: installId ? null : this.anonIdFor(error.lastAt), sessionId, seq: 0, appVersion: null, platform: null,
          engine: "", engineVersion: "", sessionNum: 0, props: {}, stack: "", frames: [],
          errorEventId: error.eventId, repeats: error.repeats,
        }))
      }
    }
  }

  /* Queues an event of the open session, a new one when none is; returns its id. */
  private trackLocked(name: string, props: Props, now: number, stack = "", frames: StackFrame[] = [],
    dataEpoch: number | null = null): string {
    this.ensureSession(now)
    const current = this.tracker.current!
    return this.emit(name, props, now, current.id, this.tracker.nextSeq(), stack, frames, dataEpoch)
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
    this.lastRepeats = now
    this.frameStats.reset()
    const device = this.readDevice()
    if (this.state.installId) this.state.sessionCount++
    const check = checkEvent("session_start", device)
    if (check.problem) this.log.warn(check.problem)
    this.startDevice = new Set(Object.keys(check.props ?? {}))
    const current = this.tracker.current!
    this.emit("session_start", check.props ?? {}, now, current.id, this.tracker.nextSeq())
    this.saveSession(now)
    /*
     * At the install's first session, or its first since the app's data was deleted (onDataEpoch). Marked sent only
     * after the session is stored: a closed tab between the two sends it again in session 2, never loses it.
     */
    if (this.state.installId && !this.state.firstLaunchSent) {
      this.emit("first_launch", {}, now, current.id, this.tracker.nextSeq())
      this.state.firstLaunchSent = true
      this.save()
    }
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
    this.queueRepeats(ended.id, this.host.clock.now())
    this.withMeasures(ended)
    this.gameStart = null
    const props = { ...sessionEndProps(ended, at, reason), ...this.lateDevice() }
    this.emit("session_end", props, at, ended.id, ended.nextSeq)
    this.store.saveSession(this.host.tabId, null)
    this.save()
  }

  private saveSession(now: number): void {
    const open = this.tracker.current
    if (open) this.withMeasures(open)
    this.store.saveSession(this.host.tabId, open)
    this.save()
    this.lastSave = now
  }

  private withMeasures(session: SessionSnapshot): void {
    if (this.config.collectFps) session.frameSeconds = this.frameStats.histogram()
    if (this.quality) session.quality = this.quality
    if (this.gameStart) session.start = this.gameStart
    session.owner = this.owner()
  }

  /* The install id and session number events carry now. */
  private owner(): SessionOwner {
    return { installId: this.state.installId, sessionNum: this.state.installId ? this.state.sessionCount : 0 }
  }

  private emit(name: string, props: Props, at: number, sessionId: string, seq: number, stack = "",
    frames: StackFrame[] = [], dataEpoch: number | null = null, owner: SessionOwner = this.owner(),
    message: { log: string; text: string } | null = null): string {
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
      log: message?.log,
      text: message?.text ?? null,
    }
    this.lastEmit = this.host.clock.now()
    this.queue.append(eventJson(e))
    this.info(`Queued "${name}".`)
    return e.eventId
  }

  /*
   * The anonymous id for an event at `at`. Null with an install id. A new id at the start of each UTC week (the
   * period of the server's anonymisation salt), never for an older week: a clock set back keeps the current id.
   */
  private anonIdFor(at: number): string | null {
    if (this.state.installId) return null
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
 * duration_ms spans session_start to session_end. engaged_ms is the part the game was active. The frame rate,
 * quality level and start are the session's as last counted or saved.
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
  addStartProps(ended.start, props)
  return props
}

/* True for a queued line of a player's message ({@link FeedbackRules.eventName}). */
function isMessage(line: string): boolean {
  return messageId(line) !== null
}

/* The event id of a queued line of a player's message, null for any other line. */
function messageId(line: string): string | null {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== "object" || parsed === null) return null
    const { name, event_id: id } = parsed as { name?: unknown; event_id?: unknown }
    return name === FeedbackRules.eventName && typeof id === "string" ? id : null
  } catch {
    return null
  }
}
