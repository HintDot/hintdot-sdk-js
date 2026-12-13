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

/**
 * Lets an error through once per session, and at most {@link ErrorFilter.maxPerSession} distinct errors per
 * session: a game loop that throws would otherwise report every frame. Errors are told apart by type and
 * {@link ErrorKey}, the key the server groups by.
 */
export class ErrorFilter {
  /** Distinct errors reported per session. */
  static readonly maxPerSession = 50

  private readonly seen = new Set<string>()

  /** True the first time this type and first in-app frame (or, without one, type and {@link ErrorKey.scriptMessage}) occur. */
  admit(type: string, message: string, frames: readonly StackFrame[]): boolean {
    if (this.seen.size >= ErrorFilter.maxPerSession) return false
    const frame = ErrorKey.frame(frames)
    const key = frame ? `${type}\nframe\n${frame}` : `${type}\nmessage\n${ErrorKey.scriptMessage(frames, message)}`
    return this.add(key)
  }

  /**
   * True the first time this type and masked message occur in the session, while under the cap. A console
   * line is keyed by its message, not its frame: one function often logs several different lines.
   */
  admitLogged(type: string, message: string): boolean {
    if (this.seen.size >= ErrorFilter.maxPerSession) return false
    return this.add(`${type}\nmessage\n${ErrorKey.message(message)}`)
  }

  /** Starts counting afresh: a new session began. */
  reset(): void {
    this.seen.clear()
  }

  private add(key: string): boolean {
    if (this.seen.has(key)) return false
    this.seen.add(key)
    return true
  }
}
