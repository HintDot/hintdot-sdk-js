import type { HttpResult, RandomSource } from "./host"

/** What to do with a batch after a send attempt. */
export type SendAction =
  /** Stored or a known repeat: delete the batch, send the next one. */
  | "delete"
  /** Rejected for good: delete the batch without retrying, and say why. */
  | "drop"
  /** Too large: send it in halves. */
  | "split"
  /** The key is unknown or was replaced: keep the queue, send nothing until the next page load. */
  | "stop"
  /** Not received: keep the batch and try again after the delay. */
  | "retry"

/** A {@link SendAction} and, for `retry`, how long to wait. */
export interface SendDecision {
  action: SendAction
  delayMs: number
}

/** The wait after the first failure. */
export const FIRST_BACKOFF_MS = 30_000

/** The longest wait between attempts. */
export const MAX_BACKOFF_MS = 15 * 60_000

/**
 * The answer to a send attempt, by status code, as in every HintDot SDK: 2xx delete. 401 stop. 413 split. 0,
 * 408, 429 and 5xx retry, after the longer of the backoff and `Retry-After`. Any other status drop.
 * `failures` counts the failed attempts in a row, this one included, from 1.
 */
export function decide(result: HttpResult, failures: number, random: RandomSource): SendDecision {
  const status = result.status
  if (status >= 200 && status < 300) return { action: "delete", delayMs: 0 }
  if (status === 401) return { action: "stop", delayMs: 0 }
  if (status === 413) return { action: "split", delayMs: 0 }
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    let delay = backoff(failures, random)
    if (result.retryAfterMs !== undefined && result.retryAfterMs > delay) delay = result.retryAfterMs
    return { action: "retry", delayMs: delay }
  }
  return { action: "drop", delayMs: 0 }
}

/**
 * 30 s after the first failure, doubling to at most 15 minutes, then spread by ±20% so that players who lost
 * the connection together do not come back together. Never above the cap.
 */
export function backoff(failures: number, random: RandomSource): number {
  const steps = Math.max(0, Math.min(failures, 20) - 1)
  let ms = Math.min(FIRST_BACKOFF_MS * 2 ** steps, MAX_BACKOFF_MS)
  ms *= 0.8 + 0.4 * random()
  return Math.round(Math.min(ms, MAX_BACKOFF_MS))
}

/**
 * Why a send failed, for the log: the HTTP status, or the server that gave no answer. The address shows the usual
 * mistake, a forgotten port. Without the path, and without a user and password an address may hold.
 */
export function failure(status: number, url: string): string {
  if (status !== 0) return `HTTP ${status}`
  try {
    return `no answer from ${new URL(url).origin}`
  } catch {
    return `no answer from ${url}`
  }
}
