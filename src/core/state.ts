import { gameStartFrom } from "./gameStart"
import type { KeyValueStore, Log } from "./host"
import type { SessionSnapshot } from "./session"

/** The player's answer to the game's consent dialog. */
export type HintDotConsent = "unknown" | "granted" | "denied"

/** One level's counts on this install. */
export interface LevelCount {
  /** The `level_start` events sent for the level. */
  starts: number
  /** The `level_complete` events that closed a start of the level. */
  passes: number
}

/** What the SDK keeps between page loads, shared by every tab of the game. */
export interface SdkState {
  /** The player's consent answer. Stored even when it is "no", so the next load keeps it. */
  consent: HintDotConsent
  /** The install id, full mode after consent only. */
  installId: string | null
  /** The random id anonymous events carry instead of an install id, replaced each UTC week. */
  anonId: string | null
  /** The Monday (UTC, `yyyy-MM-dd`) of the week `anonId` was made for. */
  anonWeek: string | null
  /** True once `first_launch` was queued for this install. */
  firstLaunchSent: boolean
  /** The game version of the last session. Null before the first one. */
  version: string | null
  /** The build of the last session. Null before the first one. */
  build: string | null
  /** Sessions of this install id, counting the one consent was given in. 0 without an id. */
  sessionCount: number
  /** True while the player has opted out of all collection, the anonymous kind included. */
  optedOut: boolean
  /** The install's counts per level, by the `level` property as text. */
  levels: Record<string, LevelCount>
  /**
   * The app's data epoch as the server last named it (`data_epoch` in its answer, epoch milliseconds): the data
   * `levels` were counted for. Null before the first answer that names one.
   */
  dataEpoch: number | null
}

/** A fresh state: no answer, no id, nothing counted. */
export function freshState(): SdkState {
  return {
    consent: "unknown",
    installId: null,
    anonId: null,
    anonWeek: null,
    firstLaunchSent: false,
    version: null,
    build: null,
    sessionCount: 0,
    optedOut: false,
    levels: {},
    dataEpoch: null,
  }
}

/** A session another tab or an earlier page left open, with the tab it belongs to. */
export interface StoredSession {
  tabId: string
  session: SessionSnapshot
}

/**
 * Reads and writes {@link SdkState} under `<prefix>state`, and each tab's open session under
 * `<prefix>session.<tab id>`: two tabs of the game each play their own session, and recovery must not end a
 * session another tab is still playing. A write that fails is warned about once until a write succeeds.
 * Never throws.
 *
 * The consent answer, the opt-out and the install id they give or take are kept apart under
 * `<prefix>consent`, written only when the player answers. Every tab writes the rest of the state often, the
 * whole of it at once: a tab that wrote before it heard of a "no" in another tab would write the old "yes"
 * back, and both tabs would collect again.
 */
export class StateStore {
  private warned = false

  constructor(
    private readonly store: KeyValueStore,
    private readonly prefix: string,
    private readonly log: Log,
  ) {}

  /** The key the state is kept under: the browser layer listens for another tab's writes to it. */
  get stateKey(): string {
    return `${this.prefix}state`
  }

  /** The key the player's answers are kept under: the browser layer listens for another tab's writes to it. */
  get answersKey(): string {
    return `${this.prefix}consent`
  }

  /** The stored state. A fresh one when there is none or it cannot be read. */
  load(): SdkState {
    const state = this.read(this.stateKey)
    if (this.store.get(this.answersKey) === null) {
      /* The layout before the answers had their own key: the state's copy is the answer, moved to its key now,
       * since the next write of the state leaves it out. */
      if (state.consent !== "unknown" || state.optedOut || state.installId) this.saveAnswers(state)
      return state
    }
    const answers = this.read(this.answersKey)
    return { ...state, consent: answers.consent, optedOut: answers.optedOut, installId: answers.installId }
  }

  /** Writes `state`, the player's answers in it left out: {@link saveAnswers} writes them. */
  save(state: SdkState): void {
    this.write(this.stateKey, JSON.stringify({ ...state, consent: undefined, optedOut: undefined, installId: undefined }))
  }

  /** Writes the player's answers in `state`: the consent answer, the opt-out and the install id. */
  saveAnswers(state: SdkState): void {
    this.write(this.answersKey, JSON.stringify({ consent: state.consent, optedOut: state.optedOut, installId: state.installId }))
  }

  /** Every stored open session, this tab's included. Unreadable ones are deleted. */
  sessions(): StoredSession[] {
    const sessions: StoredSession[] = []
    const prefix = `${this.prefix}session.`
    for (const key of this.store.keys(prefix)) {
      const session = sessionFrom(this.store.get(key))
      if (session) sessions.push({ tabId: key.slice(prefix.length), session })
      else this.store.remove(key)
    }
    return sessions
  }

  /** Writes the tab's open session, or deletes it for null. */
  saveSession(tabId: string, session: SessionSnapshot | null): void {
    const key = `${this.prefix}session.${tabId}`
    if (session) this.write(key, JSON.stringify(session))
    else this.store.remove(key)
  }

  private read(key: string): SdkState {
    const text = this.store.get(key)
    if (text === null) return freshState()
    try {
      const json: unknown = JSON.parse(text)
      if (json && typeof json === "object" && !Array.isArray(json)) return fromJson(json as Record<string, unknown>)
    } catch {
      /* Falls through to the reset below. */
    }
    this.log.warn("The SDK's stored state is unreadable and was reset.")
    return freshState()
  }

  private write(key: string, value: string): void {
    if (this.store.set(key, value)) {
      this.warned = false
      return
    }
    if (!this.warned) {
      this.warned = true
      this.log.warn("Could not write the SDK's state to the browser's storage: it is full or switched off.")
    }
  }
}

function fromJson(json: Record<string, unknown>): SdkState {
  const state = freshState()
  const consent = json.consent
  state.consent = consent === "granted" || consent === "denied" ? consent : "unknown"
  state.installId = text(json.installId)
  state.anonId = text(json.anonId)
  state.anonWeek = text(json.anonWeek)
  state.firstLaunchSent = json.firstLaunchSent === true
  state.version = text(json.version)
  state.build = text(json.build)
  state.sessionCount = count(json.sessionCount)
  state.optedOut = json.optedOut === true
  const levels = json.levels
  if (levels && typeof levels === "object" && !Array.isArray(levels)) {
    for (const [level, value] of Object.entries(levels as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        const entry = value as Record<string, unknown>
        state.levels[level] = { starts: count(entry.starts), passes: count(entry.passes) }
      }
    }
  }
  state.dataEpoch = epochOf(json.dataEpoch)
  return state
}

function sessionFrom(text: string | null): SessionSnapshot | null {
  if (text === null) return null
  try {
    const json = JSON.parse(text) as Record<string, unknown>
    const id = json.id
    if (typeof id !== "string" || typeof json.startedAt !== "number" || typeof json.lastActivity !== "number") {
      return null
    }
    const session: SessionSnapshot = {
      id,
      startedAt: json.startedAt,
      lastActivity: json.lastActivity,
      engagedMs: count(json.engagedMs),
      nextSeq: count(json.nextSeq),
    }
    if (Array.isArray(json.frameSeconds)) session.frameSeconds = json.frameSeconds.map(count)
    if (typeof json.quality === "string") session.quality = json.quality
    const start = gameStartFrom(json.start)
    if (start) session.start = start
    const owner = json.owner as Record<string, unknown> | null | undefined
    if (owner && typeof owner === "object") session.owner = { installId: typeof owner.installId === "string" ? owner.installId : null, sessionNum: count(owner.sessionNum) }
    return session
  } catch {
    return null
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** A data epoch as the server sends it: a whole number of milliseconds. Null for anything else. */
export function epochOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}
