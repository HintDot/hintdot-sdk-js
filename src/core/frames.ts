import type { Props } from "./rules"

/** The highest frame count with its own counter. More frames in a second count as this many. */
export const MAX_FPS = 240

/** A second with fewer frames than this is slow: 30 less 10%, so a game capped at 30 is not. */
export const SLOW_FRAMES = 27

const SECOND = 1000

/**
 * Counts a session's frames per second of play into a histogram: one counter per frame count from 0 to
 * {@link MAX_FPS}, the last one for that many and more. Only a whole second counts, and only when every frame
 * in it was clean (played, not loading). A second some part of which the game was unfocused, hidden or
 * loading, and one followed by a second without a single frame, is left out.
 */
export class FrameStats {
  private seconds: number[] = new Array<number>(MAX_FPS + 1).fill(0)
  private windowStart: number | null = null
  private frames = 0
  private spoiled = false

  /** Counts one rendered frame at `now`. `clean` false (unfocused, hidden, loading) leaves its second out. */
  frame(now: number, clean: boolean): void {
    if (this.windowStart === null || now < this.windowStart) {
      this.openAt(now, clean)
      return
    }
    const since = now - this.windowStart
    if (since < SECOND) {
      this.frames++
      if (!clean) this.spoiled = true
      return
    }
    if (since < 2 * SECOND && !this.spoiled) {
      this.seconds[Math.min(this.frames, MAX_FPS)]!++
      this.openAt(this.windowStart + SECOND, clean)
      return
    }
    /* A whole second without a frame, or a spoiled one: the next second starts at this frame. */
    this.openAt(now, clean)
  }

  /** Leaves the second under way out: the game's focus, visibility or loading changed in it. */
  spoil(): void {
    this.spoiled = true
  }

  /** Forgets every second counted: a new session starts. */
  reset(): void {
    this.seconds = new Array<number>(MAX_FPS + 1).fill(0)
    this.windowStart = null
  }

  /** A copy of the histogram: index is frames in a second, value how many seconds had that many. */
  histogram(): number[] {
    return this.seconds.slice()
  }

  private openAt(at: number, clean: boolean): void {
    this.windowStart = at
    this.frames = 1
    this.spoiled = !clean
  }
}

/**
 * Adds the `session_end` properties of a histogram: `fps_median`, `fps_low` (the 5th percentile),
 * `fps_seconds` and `fps_slow_seconds`. Nothing when no second was counted or there is no histogram.
 */
export function addFrameProps(histogram: readonly number[] | undefined, props: Props): void {
  if (!histogram) return
  let total = 0
  let slow = 0
  histogram.forEach((count, fps) => {
    total += count
    if (fps < SLOW_FRAMES) slow += count
  })
  if (total === 0) return
  props.fps_median = percentile(histogram, total, 0.5)
  props.fps_low = percentile(histogram, total, 0.05)
  props.fps_seconds = total
  props.fps_slow_seconds = slow
}

/* The lowest frame count that at least `share` of the seconds reach or fall under: the nearest-rank percentile. */
function percentile(histogram: readonly number[], total: number, share: number): number {
  const rank = Math.max(1, Math.ceil(total * share))
  let seen = 0
  for (let fps = 0; fps < histogram.length; fps++) {
    seen += histogram[fps]!
    if (seen >= rank) return fps
  }
  return histogram.length - 1
}
