import { EventRules, checkEvent, type Props } from "./rules"

/** The server's rules for a player's message ({@link HintDotClient.sendFeedback}), checked before it is sent. */
export const FeedbackRules = {
  /** The name of the event a message is sent as. */
  eventName: "feedback",
  /** The property a message's category is sent in. */
  categoryProp: "category",
  /** A message's text is kept to at most this many characters. A longer one is cut. */
  maxTextLength: 4096,
  /** The most messages one running game sends in any minute. More are dropped. */
  maxPerMinute: 5,
} as const

/** A message's category: a bug report, an idea for the game, or any other message. */
export type FeedbackCategory = "bug" | "idea" | "other"

/** Every {@link FeedbackCategory}, the server's list. */
export const FEEDBACK_CATEGORIES: readonly FeedbackCategory[] = ["bug", "idea", "other"]

/** True for no category (`null` or `undefined`) and for each {@link FeedbackCategory}. */
export function isCategory(category: unknown): category is FeedbackCategory | null | undefined {
  return category === null || category === undefined || (FEEDBACK_CATEGORIES as readonly unknown[]).includes(category)
}

/**
 * The text as it is sent: cut to {@link FeedbackRules.maxTextLength}, never inside a surrogate pair. Null when it is
 * not a string, or empty or only white space, which is not sent.
 */
export function feedbackText(text: unknown): { text: string; cut: boolean } | null {
  if (typeof text !== "string" || text.trim() === "") return null
  if (text.length <= FeedbackRules.maxTextLength) return { text, cut: false }
  let end = FeedbackRules.maxTextLength
  if (isHighSurrogate(text.charCodeAt(end - 1))) end--
  return { text: text.slice(0, end), cut: true }
}

/**
 * The properties a message is sent with: the game's own, checked by the event rules, and the category. A `category`
 * among the game's is replaced by the category given, or removed when none is. Properties that break the rules are
 * left out with a `problem` for the developer, so the text still goes.
 */
export function feedbackProps(category: FeedbackCategory | null, props: unknown): { props: Props; problem?: string } {
  let clean: Props = {}
  let problem: string | undefined
  if (props !== undefined && props !== null) {
    if (typeof props !== "object" || Array.isArray(props)) {
      problem = "A feedback message has properties that are not an object: it is sent without them."
    } else {
      const own = Object.fromEntries(Object.entries(props as Record<string, unknown>)
        .filter(([key]) => key !== FeedbackRules.categoryProp))
      const room = EventRules.maxProps - (category === null ? 0 : 1)
      const count = Object.keys(own).length
      const check = checkEvent(FeedbackRules.eventName, own)
      if (count > room) {
        problem = `A feedback message has ${count} properties: at most ${room} are accepted beside its category. It is sent without them.`
      } else if (!check.props) {
        problem = `${check.problem} The feedback message is sent without its properties.`
      } else {
        clean = check.props
      }
    }
  }
  if (category !== null) clean[FeedbackRules.categoryProp] = category
  return { props: clean, problem }
}

/**
 * Whether a message at `now` keeps within {@link FeedbackRules.maxPerMinute} of the times in `sent`, which it then
 * joins. A clock set back forgets the times after it.
 */
export function admitFeedback(sent: number[], now: number): boolean {
  while (sent.length > 0 && (now - sent[0]! >= 60_000 || now < sent[0]!)) sent.shift()
  if (sent.length >= FeedbackRules.maxPerMinute) return false
  sent.push(now)
  return true
}

/*
 * A URL or an absolute path, as the C# core reads one, each only where a word starts (group 1 is what comes before
 * it), so a relative "assets/a/b" or a date stays. Group 1 stands in for a lookbehind, which Safari before 16.4
 * cannot parse: the whole SDK would fail to load. A URL (group 2, a scheme of two letters or more and "://") is taken
 * up to a space here, and {@link urlEnd} finds where it really ends. A path (group 3) is a Windows drive or UNC share,
 * or any POSIX path of two parts or more, wherever it is mounted: a list of home folders always misses one
 * (/media/name, /run/media/name). A folder may hold spaces as long as it does not end with one, so "a.txt to /b/c"
 * is two paths. A Windows folder holds no ":", which Windows forbids, so "a.txt to D:\b" is two paths too. A POSIX
 * folder may hold one and its separator is "/" only. The last part ends at a space, quote or bracket, and keeps a
 * ":123" line number.
 */
const ABSOLUTE_PATH = /(^|[^A-Za-z0-9_.~/\\-])(?:([A-Za-z][A-Za-z0-9+.-]+:\/\/[^\s<>]*)|((?:[A-Za-z]:[\\/]|\\\\)(?:(?:[^\\/\r\n:'"[\]()]*[^\s\\/:'"[\]()])?[\\/])*[^\s\\/'"[\]()]*|\/[^\s\\/'"[\]()]+\/(?:(?:[^/\r\n'"[\]()]*[^\s/'"[\]()])?\/)*[^\s\\/'"[\]()]*))/g

/**
 * `text` with every absolute path cut to its last part (`C:\Users\name\Game\save.dat` and
 * `/media/name/Game/save.dat` become `save.dat`), a `file://` URL too, and every other URL without its query and
 * fragment, which may hold a token.
 */
export function scrubPaths(text: string): string {
  return text.replace(ABSOLUTE_PATH, (_match, before: string, url: string | undefined, path: string | undefined) => {
    if (url === undefined) return before + fileName(path!)
    const end = urlEnd(url, before)
    const address = url.slice(0, end).replace(/[?#].*$/, "")
    /* What follows the URL is text again, and may hold a path. */
    return before + (/^file:/i.test(address) ? fileName(address) : address) + scrubPaths(url.slice(end))
  })
}

/*
 * Where a URL ends: at a closing bracket it did not open, so "url(…)" and "(see …)" keep theirs, at a quote in its
 * address, or in its query at the quote it was opened with (`before`). Brackets inside it ("[::1]", "filter[]") and
 * other quotes in its query belong to it, so a token after them goes with the query. In the query an unopened bracket
 * ends it only when no "=" or "&" follows ("?filter=)&token=…" goes on): a wrong guess drops text, never a token.
 */
function urlEnd(url: string, before: string): number {
  let depth = 0
  let query = false
  for (let i = 0; i < url.length; i++) {
    const c = url[i]
    if (c === "?" || c === "#") query = true
    else if (c === "(" || c === "[") depth++
    else if (c === ")" || c === "]") {
      if (depth > 0) depth--
      else if (!query || !/[=&]/.test(url.slice(i))) return i
    } else if ((c === "'" || c === '"') && (!query || c === before)) return i
  }
  return url.length
}

function fileName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "")
  const slash = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"))
  return slash < 0 ? trimmed : trimmed.slice(slash + 1)
}

/**
 * The game's last console lines, kept in memory for a message that attaches them. Never stored or sent otherwise.
 * Every absolute path is cut to its file name as the line comes in.
 */
export class LogTail {
  /** The kept lines, at most this many characters together with their line breaks. */
  static readonly maxLength = 4096

  private readonly lines: string[] = []
  private length = 0

  /** Keeps one line, dropping the oldest past {@link LogTail.maxLength}. A longer line keeps its end. */
  add(line: string): void {
    if (!line) return
    let kept = scrubPaths(line.trimEnd())
    if (!kept) return
    if (kept.length > LogTail.maxLength) {
      kept = kept.slice(kept.length - LogTail.maxLength)
      if (isLowSurrogate(kept.charCodeAt(0))) kept = kept.slice(1)
    }
    this.lines.push(kept)
    this.length += kept.length + 1
    /* The last line's break is not sent, hence the 1 off. */
    while (this.length - 1 > LogTail.maxLength && this.lines.length > 1) this.length -= this.lines.shift()!.length + 1
  }

  /** The kept lines, oldest first, one per line. Empty when none are kept. */
  text(): string {
    return this.lines.join("\n")
  }

  /** Forgets every kept line. */
  clear(): void {
    this.lines.length = 0
    this.length = 0
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}
