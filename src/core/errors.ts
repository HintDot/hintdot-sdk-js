import { cut } from "./rules"

/** One frame of an error's stack, as sent in the event's `frames`: the format every HintDot SDK sends. */
export interface StackFrame {
  /** The function as the browser names it (`Game.update`), empty for an anonymous one. */
  function: string
  /** The script's address without its query. */
  module?: string
  /** The script's file name without its folder. */
  file?: string
  /** The line, from 1. */
  line?: number
  /** The column, from 1. */
  column?: number
  /** True for the game's own code: a script of the page's site, never a browser extension's. */
  in_app: boolean
}

/**
 * What an error is grouped by, the server's grouping rule for a browser game: the function of the first in-app
 * frame, or without one the file of the first in-app frame and the message with hex ids and numbers masked,
 * quoted text kept ({@link ErrorKey.scriptMessage}). A JavaScript message names what failed in quotes ("reading
 * 'map'"), and V8 leaves many functions unnamed. A console line is keyed by its message with quoted text masked
 * too ({@link ErrorKey.message}), as in every SDK. Used to dedup on the device. A change here is a change in the
 * server.
 */
export const ErrorKey = {
  /** The masked message is cut to this many characters. */
  maxMessage: 200,

  /** The function of the first in-app frame, trimmed. Empty when no frame is in-app. */
  frame(frames: readonly StackFrame[]): string {
    for (const frame of frames) {
      const fn = (frame.function || "").trim()
      if (frame.in_app && fn) return fn
    }
    return ""
  },

  /** `message` with quoted text masked as `'*'`, then hex ids as `*`, then numbers as `#`, cut. */
  message(message: string): string {
    return message ? masked(message.replace(/'[^']*'|"[^"]*"/g, "'*'")) : ""
  },

  /**
   * The key of an error without a named in-app frame: the first in-app frame's file, a space and `message` with
   * hex ids as `*` and numbers as `#`, quoted text kept, cut. The message alone when no frame is in-app.
   */
  scriptMessage(frames: readonly StackFrame[], message: string): string {
    const file = (frames.find((frame) => frame.in_app)?.file || "").trim()
    const text = message ? masked(message) : ""
    return file ? `${file} ${text}` : text
  },
}

/* Hex ids as `*`, then numbers as `#`, cut. */
function masked(text: string): string {
  return cut(text
    .replace(/0x[0-9a-fA-F]+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{16,}/g, "*")
    .replace(/[0-9]+(\.[0-9]+)?/g, "#"), ErrorKey.maxMessage)
}

/** An error the session sent, and how often it came again. */
export interface ReportedError {
  /** The `event_id` it was sent under. Empty until it was. */
  eventId: string
  /** How many times it came after the first, in the session so far. */
  repeats: number
  /** When it last came, device time. */
  lastAt: number
}

/**
 * Lets an error through once per session, and at most {@link ErrorFilter.maxPerSession} distinct errors per
 * session: a game loop that throws would otherwise report every frame. Errors are told apart by type and
 * {@link ErrorKey}, the key the server groups by. What it holds back it counts, so the server learns how often
 * each error came ({@link ErrorFilter.takeRepeats}).
 */
export class ErrorFilter {
  /** Distinct errors reported per session. */
  static readonly maxPerSession = 50

  private readonly seen = new Map<string, ReportedError>()
  /* The errors that came again since takeRepeats was last called. */
  private readonly repeated = new Set<ReportedError>()

  /**
   * The error to send, the first time this type and first in-app frame (or, without one, type and
   * {@link ErrorKey.scriptMessage}) occur, while under the cap: the caller sets its `eventId`. Null for one that is not
   * sent: a repeat, counted also past the cap, or a new error over it.
   */
  admit(type: string, message: string, frames: readonly StackFrame[], now: number): ReportedError | null {
    const frame = ErrorKey.frame(frames)
    const key = frame ? `${type}\nframe\n${frame}` : `${type}\nmessage\n${ErrorKey.scriptMessage(frames, message)}`
    return this.add(key, now)
  }

  /**
   * As {@link admit} for a console line. It is keyed by its message, not its frame: one function often logs several different lines.
   */
  admitLogged(type: string, message: string, now: number): ReportedError | null {
    return this.add(`${type}\nmessage\n${ErrorKey.message(message)}`, now)
  }

  /** The errors that came again since the last call, each with its count of the whole session. */
  takeRepeats(): ReportedError[] {
    const taken = [...this.repeated]
    this.repeated.clear()
    return taken
  }

  /** Starts counting afresh: a new session began. */
  reset(): void {
    this.seen.clear()
    this.repeated.clear()
  }

  private add(key: string, now: number): ReportedError | null {
    const known = this.seen.get(key)
    if (known) {
      known.repeats++
      known.lastAt = now
      this.repeated.add(known)
      return null
    }
    if (this.seen.size >= ErrorFilter.maxPerSession) return null
    const error = { eventId: "", repeats: 0, lastAt: now }
    this.seen.set(key, error)
    return error
  }
}
