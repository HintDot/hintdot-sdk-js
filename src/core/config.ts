import type { SendLock } from "./dispatcher"
import type { Clock, KeyValueStore, Log, FileStore, RandomSource, Transport } from "./host"

/**
 * How the SDK identifies the player.
 *
 * - `full`: waits for the player's answer, and nothing is stored or sent before it. An install id once the
 *   player agrees (retention, returning players). Nothing at all after a refusal or a withdrawal.
 * - `anonymous`: never an identifier on the device, whatever the player answers. The server counts players by
 *   a random id renewed each week. No retention. The developer's choice for the whole game, which needs a
 *   consent-free legal basis, never a fallback after a player's refusal.
 */
export type HintDotMode = "full" | "anonymous"

/**
 * What the SDK reports of the game's faults and console. Each level sends what the ones before it send.
 *
 * - `none`: nothing.
 * - `exceptions`: uncaught errors and unhandled promise rejections.
 * - `errors`: adds `console.error` lines, as `error` events.
 * - `warnings`: adds `console.warn` lines, as `warning` events.
 * - `logs`: adds every other console line, as `log` events.
 */
export type HintDotReportLevel = "none" | "exceptions" | "errors" | "warnings" | "logs"

/** The rank of a report level: a higher one sends what a lower one sends. */
export const reportRank: Record<HintDotReportLevel, number> = {
  none: 0,
  exceptions: 1,
  errors: 2,
  warnings: 3,
  logs: 4,
}

/** What the developer configures and what the game reports about itself. */
export interface ClientConfig {
  /** The app's ingestion key from the dashboard. */
  apiKey: string
  /** The service's base URL, `https://api.hintdot.com`. */
  endpoint: string
  mode: HintDotMode
  /** The game's version. */
  appVersion: string
  /** The build id. A change with the same version is an update too. Empty when unknown. */
  build: string
  /** The platform tag, `web`. */
  platform: string
  /** The SDK and its version, `js/0.1.0`. */
  sdk: string
  /** The game engine's name in lower case (`phaser`), sent on every event. Empty when none. */
  engine: string
  /** The engine's version, sent on every event. Empty when unknown. */
  engineVersion: string
  /** True for development builds: queued events are sent every 2 seconds. Stays on the device. */
  debug: boolean
  reportLevel: HintDotReportLevel
  /** True to log every event queued, held or dropped and every send's outcome. */
  verboseLog: boolean
  /** Whether {@link HintDotClient.frame} counts frames, so `session_end` carries the frame rate. */
  collectFps: boolean
  /** Whether the first session of a page carries how the game started ({@link HintDotClient.gameReady}). */
  collectStartup: boolean
  /**
   * The most space, in megabytes, that the pictures and saves of feedback messages take in the file store while they
   * wait to be sent. Past it the oldest file is dropped with a warning, and its message still goes.
   */
  maxFeedbackFilesMb: number
}

/** What the core needs from its surroundings. */
export interface ClientHost {
  clock: Clock
  transport: Transport
  /** Where the state and the queue are kept, shared with the game's other tabs. */
  store: KeyValueStore
  /** Where the files of feedback messages wait for their upload across page loads. Null: in memory only. */
  files: FileStore | null
  /**
   * Compresses a save with gzip, off the game's frame (`CompressionStream` in the browser). Null where there is no
   * such thing: a save is then not captured, with a warning. May reject.
   */
  gzip: ((bytes: Uint8Array) => Promise<Uint8Array>) | null
  log: Log
  random: RandomSource
  /** False while the device has no network at all. */
  isOnline: () => boolean
  /** One sender at a time across the game's tabs. */
  lock: SendLock
  /** The page's address: relative frames resolve against it and its host marks the game's own code. */
  pageUrl: () => string
  /** The hardware and screen properties for `session_start`. May throw: the SDK logs it and sends none. */
  deviceProps: () => Record<string, unknown>
  /** This page's id, unique among the game's tabs: its open session is kept under it. */
  tabId: string
}
