import type { GameStart } from "./gameStart"

/** A session as last saved: what recovery needs when the page was closed without a word. */
export interface SessionSnapshot {
  /** The session id (UUID v7). */
  id: string
  /** When it started. */
  startedAt: number
  /** The last moment the game was active. */
  lastActivity: number
  /** Milliseconds the game was active (visible, focused) so far. */
  engagedMs: number
  /** The `seq` of the session's next event. */
  nextSeq: number
  /** The seconds of play by frames counted in each, so a recovered session sends its frame rate. */
  frameSeconds?: number[]
  /** The game's quality level as last handed in. */
  quality?: string
  /** How the game started. Absent in a session that did not begin with its page. */
  start?: GameStart
  /**
   * The install id and session number the session was played under, so a recovered end goes with them and not
   * with the next page's, which has started its own session by then. Absent in a session saved before 0.1.0.
   */
  owner?: SessionOwner
}

/** Whose session it is: an install id (null without one) and the install's session number (0 without one). */
export interface SessionOwner {
  installId: string | null
  sessionNum: number
}

/** Inactive this long, the session is over (PostHog's inactivity timeout). */
export const SESSION_TIMEOUT_MS = 30 * 60 * 1000

/**
 * The timing of one play session: engaged time, the 30-minute inactivity timeout and the numbering of
 * events. Knows nothing of events or storage.
 *
 * The game is active while it has focus and is not paused (the tab is visible). Only active time counts as
 * engaged time. A gap of {@link SESSION_TIMEOUT_MS} or more between two calls while active (the computer
 * slept, the tab was frozen) counts as inactivity from the last call.
 */
export class SessionTracker {
  private focused = true
  private paused = false
  private mark = 0
  /* Engaged time short of a whole millisecond, carried to the next call: a game calls every frame. */
  private remainder = 0
  private inactiveSince: number | null = null
  private open: SessionSnapshot | null = null

  /** The open session as it stands, a copy. Null when none is open. */
  get current(): SessionSnapshot | null {
    return this.open ? { ...this.open } : null
  }

  /** True while the game has focus and is not paused. */
  get active(): boolean {
    return this.focused && !this.paused
  }

  /** Opens a session at `now`. The previous one, if any, is forgotten. */
  begin(id: string, now: number): void {
    this.open = { id, startedAt: now, lastActivity: now, engagedMs: 0, nextSeq: 0 }
    this.mark = now
    this.remainder = 0
    this.inactiveSince = this.active ? null : now
  }

  /** The `seq` for the next event of the open session. Throws when none is open. */
  nextSeq(): number {
    if (!this.open) throw new Error("No session is open.")
    return this.open.nextSeq++
  }

  /**
   * Counts the time up to `now`. Returns the moment the open session went inactive when it has been inactive
   * for {@link SESSION_TIMEOUT_MS} by now, else null.
   */
  advance(now: number): number | null {
    const open = this.open
    if (!open) {
      this.mark = now
      return null
    }
    if (this.active) {
      const gap = now - this.mark
      if (gap >= SESSION_TIMEOUT_MS) {
        /* Asleep or frozen, not played: the session went quiet at the last call. */
        this.inactiveSince = this.mark
        this.mark = now
        return this.inactiveSince
      }
      if (gap > 0) {
        const total = this.remainder + gap
        /* The tolerance keeps a sum of float frame times (16.666…) from losing a millisecond to rounding. */
        const whole = Math.floor(total + 1e-6)
        open.engagedMs += whole
        this.remainder = total - whole
      }
      open.lastActivity = now
    }
    this.mark = now
    if (!this.active && this.inactiveSince !== null && now - this.inactiveSince >= SESSION_TIMEOUT_MS) {
      return this.inactiveSince
    }
    return null
  }

  /** Applies a focus change at `now`. Returns as {@link advance} does, for the time before the change. */
  setFocus(focused: boolean, now: number): number | null {
    const timedOut = this.advance(now)
    this.focused = focused
    this.transition(now)
    return timedOut
  }

  /** Applies a pause change (the tab hidden) at `now`. Returns as {@link advance} does. */
  setPause(paused: boolean, now: number): number | null {
    const timedOut = this.advance(now)
    this.paused = paused
    this.transition(now)
    return timedOut
  }

  /**
   * Marks the game focused and not paused at `now`, whatever was last reported: a game event proves play, and
   * a browser may report a focus loss (an iframe click) and never the return. Returns as {@link advance}.
   */
  resume(now: number): number | null {
    const timedOut = this.advance(now)
    this.focused = true
    this.paused = false
    this.transition(now)
    return timedOut
  }

  /** Closes the open session and returns its final numbers. Null when none was open. */
  end(): SessionSnapshot | null {
    const ended = this.open
    this.open = null
    this.inactiveSince = null
    return ended
  }

  private transition(now: number): void {
    if (this.active) {
      this.inactiveSince = null
      if (this.open) this.open.lastActivity = now
    } else if (this.inactiveSince === null) {
      this.inactiveSince = now
    }
  }
}
