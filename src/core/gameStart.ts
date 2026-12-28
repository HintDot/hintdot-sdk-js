import type { Props } from "./rules"

/** How far the start got: the session began with the page. */
export const START_BEGAN = 1
/** How far the start got: the game said the player can play. 2, the first scene on screen, is the engine SDKs' only. */
export const START_READY = 3

/** The longest time sent. A longer one is a debugger or a tab left loading in the background. */
export const LONGEST_START_MS = 10 * 60 * 1000

/** The start of the game as the first session of its page carries it, saved with the session. */
export interface GameStart {
  /** The furthest stage reached: {@link START_BEGAN} or {@link START_READY}. */
  stage: number
  /** Milliseconds from the page's navigation until the player could play. Null when not reached or out of range. */
  readyMs: number | null
}

/** The start with the player able to play `ageMs` after the page's navigation, null when that is not known. */
export function readyAt(ageMs: number | null): GameStart {
  const known = ageMs !== null && ageMs > 0 && ageMs <= LONGEST_START_MS
  return { stage: START_READY, readyMs: known ? Math.max(1, Math.round(ageMs)) : null }
}

/** A start as stored. Undefined for anything that is none. */
export function gameStartFrom(value: unknown): GameStart | undefined {
  if (!value || typeof value !== "object") return undefined
  const { stage, readyMs } = value as { stage?: unknown; readyMs?: unknown }
  if (stage === START_BEGAN) return { stage, readyMs: null }
  return stage === START_READY ? readyAt(typeof readyMs === "number" ? readyMs : null) : undefined
}

/** Adds the `session_end` properties of a start: `start_stage`, and `start_ready_ms` where known. */
export function addStartProps(start: GameStart | undefined, props: Props): void {
  if (!start) return
  props.start_stage = start.stage
  if (start.readyMs !== null) props.start_ready_ms = start.readyMs
}
