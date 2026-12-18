import { HintDotClient, LEVEL_COMPLETE, LEVEL_FAIL, LEVEL_START, type HintDotStatus } from "../core/client"
import type { HintDotMode, HintDotReportLevel } from "../core/config"
import type { FeedbackCategory } from "../core/feedback"
import type { Log } from "../core/host"
import { keyHash, uuidV7 } from "../core/ids"
import type { HintDotConsent } from "../core/state"
import { deviceProps } from "./device"
import { hookConsole, hookErrors, reportThrown } from "./errorHooks"
import { liveTabs, sendLock } from "./locks"
import { browserStore } from "./storage"
import { fetchTransport } from "./transport"

declare const __SDK_VERSION__: string

/** The SDK's version, sent as `js/<version>`. */
export const SDK_VERSION: string = typeof __SDK_VERSION__ === "string" ? __SDK_VERSION__ : "0.0.0-dev"

/** What {@link HintDot.init} takes. Only `apiKey` is required. */
export interface HintDotOptions {
  /** The app's ingestion key from the HintDot dashboard. */
  apiKey: string
  /** The service's base URL. Default `https://api.hintdot.com`. */
  endpoint?: string
  /**
   * `full` (the default) waits for {@link HintDot.setConsent}: nothing is stored or sent before the player's
   * answer. `anonymous` collects at once without an identifier: the game's choice, which needs a consent-free
   * legal basis.
   */
  mode?: HintDotMode
  /** The game's version. A new one is reported once as `app_update`. */
  appVersion?: string
  /** The build id. A new one with the same version is an update too. */
  build?: string
  /** The engine in lower case (`phaser`, `pixi`, `construct`). Empty for a plain canvas. */
  engine?: string
  /** The engine's version. */
  engineVersion?: string
  /**
   * True for a development build: queued events are sent every 2 seconds instead of 30. Default true on
   * `localhost`, `127.0.0.1` and a `file:` page, false elsewhere. The server is not told: keep a game in
   * development apart from the released one by giving it its own app and key.
   */
  debug?: boolean
  /** What faults and console lines are sent. Default `warnings`: errors, `console.error` and `console.warn`. */
  reportLevel?: HintDotReportLevel
  /** True to log every event queued or dropped and every send to the console. Default false. */
  verboseLog?: boolean
  /**
   * Whether the frame rate is measured and sent on `session_end`. Default `true`: the SDK counts the browser's
   * animation frames (`requestAnimationFrame`). They are the game's frames when the game draws on each of
   * them, as Phaser, PixiJS, Three.js and Unity do by default, and they slow down with a heavy game. They are
   * not when the game draws less often: a frame rate limit (Phaser's `fps.limit`), a loop on `setTimeout`, a
   * paused menu that still shows. `"manual"`: the game calls {@link HintDot.frame} once per frame it draws,
   * and the SDK runs no loop of its own. `false`: nothing is measured.
   */
  collectFps?: boolean | "manual"
}

/** The default service. */
export const DEFAULT_ENDPOINT = "https://api.hintdot.com"

/* The most calls kept before init: a game that never calls it must not grow without end. */
const MAX_PENDING = 1000

const console0 = typeof console === "object" ? console : undefined
const warnOf = console0?.warn?.bind(console0)
const infoOf = console0?.info?.bind(console0)
const log: Log = {
  warn: (message) => warnOf?.(`[HintDot] ${message}`),
  info: (message) => infoOf?.(`[HintDot] ${message}`),
}

let client: HintDotClient | null = null
let pending: ((c: HintDotClient) => void)[] = []
let pendingWarned = false
/* True when the game counts its own frames (`collectFps: "manual"`). */
let manualFrames = false
let frameWarned = false

/* Runs a call on the started client, or keeps it until init. Analytics never breaks the game. */
function call(run: (c: HintDotClient) => void): void {
  try {
    if (client) {
      run(client)
      return
    }
    if (pending.length >= MAX_PENDING) {
      if (!pendingWarned) {
        pendingWarned = true
        log.warn(`HintDot.init has not been called and ${MAX_PENDING} calls wait for it: later ones are dropped.`)
      }
      return
    }
    pending.push(run)
  } catch (e) {
    log.warn(`Internal error: ${String(e)}`)
  }
}

function random(): number {
  try {
    return crypto.getRandomValues(new Uint32Array(1))[0]! / 4294967296
  } catch {
    return Math.random()
  }
}

function isLocal(): boolean {
  try {
    return location.protocol === "file:" || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
      || location.hostname.endsWith(".localhost")
  } catch {
    return false
  }
}

/* Forwards the page's lifecycle to the client: visibility, focus, leaving, other tabs, the network, frames. */
function wire(c: HintDotClient, collectFps: boolean): void {
  const safely = (run: () => unknown) => () => {
    try {
      const result = run()
      if (result instanceof Promise) result.catch((e: unknown) => log.warn(`Internal error: ${String(e)}`))
    } catch (e) {
      log.warn(`Internal error: ${String(e)}`)
    }
  }
  document.addEventListener("visibilitychange", safely(() => c.onPause(document.visibilityState === "hidden")))
  window.addEventListener("blur", safely(() => c.onFocus(false)))
  window.addEventListener("focus", safely(() => c.onFocus(true)))
  window.addEventListener("pagehide", (event) => {
    /* A page kept in the back-forward cache may come back: it pauses instead of ending. */
    safely(() => ((event as PageTransitionEvent).persisted ? c.onPause(true) : c.quit()))()
  })
  window.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) safely(() => c.onPause(false))()
  })
  window.addEventListener("storage", (event) => {
    if (event.key !== null && c.stateKeys.includes(event.key)) safely(() => c.syncState())()
  })
  window.addEventListener("online", safely(() => {
    c.flush()
    return c.tick()
  }))
  setInterval(safely(() => c.tick()), 1000)
  if (collectFps && typeof requestAnimationFrame === "function") {
    const loop = () => {
      safely(() => c.frame())()
      requestAnimationFrame(loop)
    }
    requestAnimationFrame(loop)
  }
}

/**
 * HintDot for browser games: sessions, levels, frame rate and errors, queued in the browser and sent in
 * batches. Call {@link HintDot.init} once. Every other call made before it is kept and runs after it. No call
 * throws: problems are logged to the console with a `[HintDot]` prefix.
 *
 * ```js
 * HintDot.init({ apiKey: "your-key", appVersion: "1.0.0" })
 * HintDot.setConsent(true) // after the player agrees, in the default full mode
 * HintDot.levelStart("1-1")
 * ```
 */
export const HintDot = {
  /** The SDK's version. */
  version: SDK_VERSION,

  /** True once {@link init} has started the SDK on this page. */
  get isInitialized(): boolean {
    return client !== null
  },

  /** The player's stored consent answer: `unknown` until {@link setConsent}, also before init. */
  get consent(): HintDotConsent {
    return client?.consent ?? "unknown"
  },

  /** True while the player has opted out of all collection. */
  get optedOut(): boolean {
    return client?.optedOut ?? false
  },

  /**
   * Starts the SDK on this page. Later calls are ignored with a warning. Logs and does nothing without an API
   * key or outside a browser.
   */
  init(options: HintDotOptions): void {
    try {
      if (client) {
        log.warn("HintDot.init was called again: the first call's settings stay.")
        return
      }
      if (typeof window !== "object" || typeof document !== "object") {
        log.warn("HintDot runs in a browser page only.")
        return
      }
      if (!options || typeof options.apiKey !== "string" || !options.apiKey) {
        log.warn("HintDot.init needs an apiKey: the SDK stays off.")
        return
      }
      const collectFps = options.collectFps !== false
      manualFrames = options.collectFps === "manual"
      const reportLevel = options.reportLevel ?? "warnings"
      const tabId = uuidV7(Date.now(), random)
      const prefix = `hintdot.${keyHash(options.apiKey)}.`
      const started = new HintDotClient({
        apiKey: options.apiKey,
        endpoint: options.endpoint || DEFAULT_ENDPOINT,
        mode: options.mode === "anonymous" ? "anonymous" : "full",
        appVersion: options.appVersion ?? "",
        build: options.build ?? "",
        platform: "web",
        sdk: `js/${SDK_VERSION}`,
        engine: (options.engine ?? "").toLowerCase(),
        engineVersion: options.engineVersion ?? "",
        debug: options.debug ?? isLocal(),
        reportLevel,
        verboseLog: options.verboseLog === true,
        collectFps,
      }, {
        clock: { now: () => Date.now() },
        transport: fetchTransport,
        store: browserStore(log),
        log,
        random,
        isOnline: () => typeof navigator !== "object" || navigator.onLine !== false,
        lock: sendLock(`${prefix}send`),
        pageUrl: () => location.href,
        deviceProps,
        tabId,
      })
      started.start()
      client = started
      if (document.visibilityState === "hidden") void started.onPause(true)
      wire(started, collectFps && !manualFrames)
      hookErrors(started)
      hookConsole(started, reportLevel)
      void liveTabs(`${prefix}tab.`, tabId).then((alive) => started.recover(alive))
      const calls = pending
      pending = []
      for (const run of calls) call(run)
    } catch (e) {
      log.warn(`HintDot could not start: ${String(e)}`)
    }
  },

  /** Sends a custom event. A bad name or key is a warning in the console, not an event. */
  track(name: string, props?: Record<string, unknown>): void {
    call((c) => c.track(name, props))
  },

  /** The recommended `level_start` event with `level`. The SDK adds `attempt` and `passes`. */
  levelStart(level: string | number, props?: Record<string, unknown>): void {
    call((c) => c.track(LEVEL_START, { ...props, level }))
  },

  /** The recommended `level_complete` event with `level` and, when given, `time_sec`. */
  levelComplete(level: string | number, timeSec?: number, props?: Record<string, unknown>): void {
    call((c) => c.track(LEVEL_COMPLETE, { ...props, level, ...(timeSec === undefined ? {} : { time_sec: timeSec }) }))
  },

  /** The recommended `level_fail` event with `level` and, when given, `reason`. */
  levelFail(level: string | number, reason?: string, props?: Record<string, unknown>): void {
    call((c) => c.track(LEVEL_FAIL, { ...props, level, ...(reason === undefined ? {} : { reason }) }))
  },

  /**
   * Sends a message the player wrote in the game's own feedback form, at once rather than at the send interval. The SDK draws no form: the game shows its own, with an "Attach technical details" check that is off
   * until the player ticks it, and the list of what it attaches under it: game version, platform and the last lines
   * of the console.
   *
   * With consent, or in anonymous mode, the message belongs to the player's session like any event, so the Feedback
   * screen shows what the player did before it. Without consent it is still sent, as the message alone: no install
   * id, session or device, and the version and platform only when the player attached the details. An empty text is
   * not sent, one over 4,096 characters is cut, a category other than `"bug"` or `"other"` is left out, and more
   * than 5 messages a minute are dropped, each with a console warning.
   *
   * ```js
   * HintDot.sendFeedback(form.text, "bug", { level: "1-2" }, form.attachDetails)
   * ```
   */
  sendFeedback(text: string, category?: FeedbackCategory | null, props?: Record<string, unknown> | null,
    attachDetails?: boolean): void {
    call((c) => {
      c.sendFeedback(text, category, props, attachDetails === true)
      /* Now, not at the next tick: a player often closes the tab right after writing. */
      void c.tick()
    })
  },

  /** Reports an error the game caught itself, as an `error` event with its stack. */
  error(error: unknown): void {
    call((c) => reportThrown(c, error, "Error"))
  },

  /**
   * Records the player's answer to the game's consent dialog, kept by later visits and the game's other tabs.
   * In full mode `true` starts collecting from that moment: nothing from before the answer is sent. `false`
   * deletes what was collected and stops collecting.
   */
  setConsent(granted: boolean): void {
    call((c) => c.setConsent(granted === true))
  },

  /**
   * The player's "do not count me", for a settings screen: `true` deletes everything collected and stops all
   * collection, the anonymous kind included, on later visits too. `false` starts again.
   */
  setOptOut(optedOut: boolean): void {
    call((c) => c.setOptOut(optedOut === true))
  },

  /**
   * One frame the game drew, with `collectFps: "manual"`: call it once per frame, from the game's loop (in
   * Phaser `game.events.on("poststep", () => HintDot.frame())`). Ignored with one warning otherwise, so frames
   * are never counted twice.
   */
  frame(): void {
    if (!client) return
    if (!manualFrames) {
      if (!frameWarned) log.warn('HintDot.frame is for collectFps: "manual": the SDK counts the frames itself, the call is ignored.')
      frameWarned = true
      return
    }
    try {
      client.frame()
    } catch (e) {
      log.warn(`Internal error: ${String(e)}`)
    }
  },

  /** Marks a load the game blocks on: `true` before, `false` after. Its seconds stay out of the frame rate. */
  setLoading(loading: boolean): void {
    call((c) => c.setLoading(loading === true))
  },

  /** The game's quality level by name, sent with the frame rate on `session_end`. */
  setQuality(name: string | null): void {
    call((c) => c.setQuality(name))
  },

  /** Sends the queued events now instead of at the next interval. */
  flush(): void {
    call((c) => {
      c.flush()
      void c.tick()
    })
  },

  /**
   * What is queued and how sending goes, for a debug overlay. Reads the browser's storage: a few times
   * a second at most. Null before init.
   */
  status(): HintDotStatus | null {
    try {
      return client?.status() ?? null
    } catch {
      return null
    }
  },
}
