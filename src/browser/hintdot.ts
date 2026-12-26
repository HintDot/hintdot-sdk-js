import { HintDotClient, LEVEL_COMPLETE, LEVEL_FAIL, LEVEL_START, type HintDotStatus } from "../core/client"
import type { HintDotMode, HintDotReportLevel } from "../core/config"
import type { FeedbackCategory } from "../core/feedback"
import type { Log } from "../core/host"
import { keyHash, uuidV7 } from "../core/ids"
import type { HintDotConsent } from "../core/state"
import type { HintDotSaveProvider } from "../core/save"
import { deviceProps } from "./device"
import { hookConsole, hookErrors, reportThrown } from "./errorHooks"
import { liveTabs, sendLock } from "./locks"
import { browserFiles } from "./fileStore"
import { browserGzip } from "./gzip"
import { SCREENSHOT_SIZES, capture, encodeJpeg, largestCanvas, type HintDotScreenshotSize, type ScreenshotSource } from "./screenshotCapture"
import { HintDotScreenshotMarkup } from "./screenshotMarkup"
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
  /**
   * Whether `session_end` carries how long the game took until {@link HintDot.gameReady}, and whether it got there.
   * Default true.
   */
  collectStartup?: boolean
  /**
   * The long side of a feedback screenshot ({@link HintDot.captureFeedbackScreenshot}): `small` (854 pixels),
   * `medium` (1280, the default) or `large` (1920). A smaller game is kept as it is.
   */
  screenshotSize?: HintDotScreenshotSize
  /** The JPEG quality of a feedback screenshot, 1 to 100. Default 75. */
  screenshotQuality?: number
  /**
   * The most space, in megabytes, that feedback screenshots and saves take in the browser's storage while they wait to
   * be sent, without a connection for example. Default 200. Past it the oldest file is dropped with a console warning,
   * and its message still goes. The browser may allow less. Without consent they wait in memory, at most 25 MB.
   */
  maxFeedbackFilesMb?: number
}

/** The space for waiting feedback files when the game sets none, in megabytes. */
export const DEFAULT_MAX_FEEDBACK_FILES_MB = 200

/** The JPEG quality of a feedback screenshot when the game sets none. */
export const DEFAULT_SCREENSHOT_QUALITY = 75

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
let screenshotSide: number = SCREENSHOT_SIZES.medium
let screenshotQuality = DEFAULT_SCREENSHOT_QUALITY
/* The game's save provider, kept from before init and handed to the client it starts. */
let saveProvider: HintDotSaveProvider | null = null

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

/* Milliseconds since the page was opened, by a clock that only goes forward. Null without one. */
function pageAge(): number | null {
  return typeof performance === "object" && typeof performance.now === "function" ? performance.now() : null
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
      screenshotSide = SCREENSHOT_SIZES[options.screenshotSize ?? "medium"] ?? SCREENSHOT_SIZES.medium
      const quality = Number(options.screenshotQuality ?? DEFAULT_SCREENSHOT_QUALITY)
      screenshotQuality = Number.isFinite(quality) ? Math.round(Math.min(100, Math.max(1, quality))) : DEFAULT_SCREENSHOT_QUALITY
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
        collectStartup: options.collectStartup !== false,
        maxFeedbackFilesMb: options.maxFeedbackFilesMb !== undefined && options.maxFeedbackFilesMb > 0
          ? options.maxFeedbackFilesMb : DEFAULT_MAX_FEEDBACK_FILES_MB,
      }, {
        clock: { now: () => Date.now() },
        transport: fetchTransport,
        store: browserStore(log),
        /* The database keeps its first name: pictures an earlier version left there still go. */
        files: browserFiles(`${prefix}screenshots`),
        gzip: browserGzip(),
        log,
        random,
        isOnline: () => typeof navigator !== "object" || navigator.onLine !== false,
        lock: sendLock(`${prefix}send`),
        pageUrl: () => location.href,
        deviceProps,
        tabId,
      })
      started.start()
      started.setFeedbackSaveProvider(saveProvider)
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
   * Sends a message the player wrote in the game's own feedback form, at once rather than at the send interval. The
   * SDK draws no form: the game shows its own, with an "Attach technical details" check that is off until the player
   * ticks it, and the list of what it attaches under it: game version, platform and the last lines of the console.
   * Where the game took a screenshot ({@link captureFeedbackScreenshot}) the form shows it with an "Attach screenshot"
   * check, ticked, and `attachScreenshot` is that check.
   *
   * With consent, or in anonymous mode, the message belongs to the player's session like any event, so the Feedback
   * screen shows what the player did before it. Without consent it is still sent, as the message alone: no install
   * id, session or device, and the version and platform only when the player attached the details. An empty text is
   * not sent, one over 4,096 characters is cut, a category other than `"bug"`, `"idea"` or `"other"` is left out, and more
   * than 5 messages a minute are dropped, each with a console warning.
   *
   * The screenshot goes in a request of its own once the server stored the message. With consent it waits in the
   * browser's storage until then, so a tab closed or offline sends it at the next visit. Every call drops the kept
   * screenshot, sent or not.
   *
   * Where the game took the player's save ({@link captureFeedbackSave}) the form offers an "Attach save" check, off
   * until the player ticks it, and `attachSave` is that check. The save goes after the message.
   *
   * ```js
   * HintDot.sendFeedback(form.text, "bug", { level: "1-2" }, form.attachDetails, form.attachScreenshot, form.attachSave)
   * ```
   */
  sendFeedback(text: string, category?: FeedbackCategory | null, props?: Record<string, unknown> | null,
    attachDetails?: boolean, attachScreenshot?: boolean, attachSave?: boolean): void {
    call((c) => {
      c.sendFeedback(text, category, props, attachDetails === true, attachScreenshot === true, attachSave === true)
      /* Now, not at the next tick: a player often closes the tab right after writing. */
      void c.tick()
    })
  },

  /**
   * Takes the screenshot for the next {@link sendFeedback} with `attachScreenshot`. Call it when the player presses
   * the game's "report a bug" button, before the form opens, so it shows what the player saw. Returns the picture,
   * scaled to `screenshotSize` on its long side, for the form's preview and for {@link HintDotScreenshotMarkup}, or
   * null when nothing was taken, with a console warning. A new capture replaces the kept one.
   *
   * `source` is the game's canvas, or a picture the engine made. Without it the largest canvas on the page is taken.
   * Only what is drawn on that canvas is in the picture, not the page's HTML over it. A WebGL canvas is cleared once
   * the browser shows its frame, so outside the game's own frame it reads as empty: pass the engine's snapshot
   * (Phaser's `game.renderer.snapshot`), or create the context with `preserveDrawingBuffer: true`.
   *
   * Encoded as JPEG at once with `screenshotQuality`, so a send right after carries it. Without consent the picture is
   * never written to the browser's storage. Does nothing before {@link init}.
   */
  captureFeedbackScreenshot(source?: ScreenshotSource | null): HTMLCanvasElement | null {
    if (!client) {
      log.warn("HintDot.captureFeedbackScreenshot was called before HintDot.init: no picture is taken.")
      return null
    }
    const c = client
    try {
      const from = source ?? largestCanvas()
      if (!from) {
        log.warn("A feedback screenshot was not taken: the page has no canvas.")
        c.keepScreenshot(null)
        return null
      }
      const picture = capture(from, screenshotSide)
      c.keepScreenshot(encodeJpeg(picture, screenshotQuality))
      return picture
    } catch (e) {
      log.warn(`A feedback screenshot was not taken: ${e instanceof Error ? e.message : String(e)}.`)
      c.keepScreenshot(null)
      return null
    }
  },

  /**
   * Replaces the screenshot {@link captureFeedbackScreenshot} took with the player's edited one, the marks burned in,
   * for the next {@link sendFeedback} with `attachScreenshot`. The original is dropped, so a part the player hid never
   * leaves the device. Pass the {@link HintDotScreenshotMarkup}, or any canvas. Null drops the picture. Encoded at
   * once: a picture that cannot be encoded is dropped with a warning, never replaced by the original.
   */
  setFeedbackScreenshot(edited: HintDotScreenshotMarkup | HTMLCanvasElement | null): void {
    if (!client) {
      log.warn("HintDot.setFeedbackScreenshot was called before HintDot.init: the picture is not kept.")
      return
    }
    const c = client
    try {
      const canvas = edited instanceof HintDotScreenshotMarkup ? edited.canvas : edited
      c.keepScreenshot(canvas ? encodeJpeg(canvas, screenshotQuality) : null)
    } catch (e) {
      log.warn(`An edited feedback screenshot could not be encoded: it was dropped (${e instanceof Error ? e.message : String(e)}).`)
      c.keepScreenshot(null)
    }
  },

  /**
   * Registers the game's save provider, which {@link captureFeedbackSave} calls: it returns the player's save, its
   * `data` a string (a `localStorage` save), an `ArrayBuffer` or a `Uint8Array`, or null when there is none now. It may
   * return a promise, for a save read from IndexedDB or one that takes the game long to make: the message goes at once
   * and the save follows it, while the page lives. Its argument is an `AbortSignal`, aborted when nobody needs the save any
   * more. A game that can serialise its state at any moment returns a
   * fresh snapshot, so the developer loads the game where the player was. May be called before {@link init}. Null
   * removes it.
   *
   * ```js
   * HintDot.setFeedbackSaveProvider(() => ({ name: "save.json", data: localStorage.getItem("mygame.save") ?? "" }))
   * ```
   */
  setFeedbackSaveProvider(provider: HintDotSaveProvider | null): void {
    saveProvider = typeof provider === "function" ? provider : null
    client?.setFeedbackSaveProvider(saveProvider)
  },

  /**
   * Takes the player's save for the next {@link sendFeedback} with `attachSave`. Call it with
   * {@link captureFeedbackScreenshot}, when the player presses the game's "report a bug" button: by the time they send,
   * a checkpoint may have been written over. The provider runs now. Its data is copied and compressed with gzip off
   * the game's frame (`CompressionStream`). Resolves with the size in bytes after compression, for the form's
   * "Attach save (2.3 MB)", or -1 when there is none.
   *
   * A save may hold the player's name or what they typed, so the form's check is off until the player ticks it. The
   * service takes up to 50 MB after compression: it refuses a larger one, with a console warning, and the message
   * still goes. Without consent it is kept in memory only. A save the developer downloads came through the game's
   * public key: load it as the player's word, never with code that runs what it holds (`eval`). Resolves -1 before
   * {@link init}. Never rejects.
   */
  captureFeedbackSave(): Promise<number> {
    if (!client) {
      log.warn("HintDot.captureFeedbackSave was called before HintDot.init: no save is taken.")
      return Promise.resolve(-1)
    }
    try {
      return client.captureFeedbackSave()
    } catch (e) {
      log.warn(`A feedback save was not taken: ${e instanceof Error ? e.message : String(e)}.`)
      return Promise.resolve(-1)
    }
  },

  /**
   * The player closed the form without sending: drops the picture and the save the captures took. A save the game is
   * still making is told to stop. A message already sent keeps its files. Does nothing before {@link init}.
   */
  discardFeedback(): void {
    client?.discardFeedback()
  },

  /** The player's marks on a feedback screenshot, for the game's own editor. */
  HintDotScreenshotMarkup,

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

  /**
   * Tells the SDK that the player can play now, usually when the menu is up. The time from the opening of the page (in
   * an iframe, of the game's own page) goes on `session_end`, and HintDot shows it with the share of players who left
   * before it. Only the first call of a page counts, so it may be called each time the menu opens. Called before
   * {@link HintDot.init} it keeps its own time. Nothing is sent of a page opened without the player's consent in full
   * mode, also when they give it before this call.
   */
  gameReady(): void {
    const age = pageAge()
    call((c) => c.gameReady(age))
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
