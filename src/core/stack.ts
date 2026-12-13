import type { StackFrame } from "./errors"

/*
 * Reading a browser's error stack: the V8 form (Chrome, Edge, Opera) and the Firefox and Safari form. Copied
 * from HintDot's web tracker, so a game's frames and a website's are read the same way.
 *
 * Addresses lose their query and fragment, in the stack and the message too: a query can carry a token or a
 * player's data. A frame keeps its line and column.
 */

/** The most frames read from one stack. */
export const MAX_FRAMES = 50

/**
 * The longest line of a message or stack that is read, and the most of a stack. The patterns below try every
 * "/" of a line as an address's start, so a line without spaces (a data URL, a long path) takes time growing
 * as the square of its length: 64 KB took seconds, before the filter of repeats could drop it. A frame is far
 * shorter, and the server keeps 256 characters of a message and 16 KB of a stack.
 */
export const MAX_LINE = 1024
const MAX_STACK = 64 * 1024

const EXTENSION = /^(?:chrome|moz|safari|safari-web|ms-browser)-extension:/i
// V8: "    at fn (https://site/app.js:1:2)" or "    at https://site/app.js:1:2".
const V8_FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/
// Firefox and Safari: "fn@https://site/app.js:1:2", the name may be empty.
const GECKO_FRAME = /^\s*(.*?)@(.+?):(\d+):(\d+)\s*$/
// An address's query or fragment: an absolute address's, or a relative one's, a word in any alphabet after a
// space, bracket, quote, "=", "," or a frame's "@" that holds a "/" or is followed by "?key=", or no word at
// all before "?key=" or "#key=" (location.search). It runs to the next space, short of a line and column and
// the closing brackets, quotes and punctuation before it. A "?" or "#" of plain text ("'?'", "ok?", "#42")
// stays. Text never keeps a line and column after an address: ":34:56" may be the query's own.
const QUERY = /([a-z][a-z0-9+.-]*:\/\/[^\s?#]*|(?:^|[\s([{'"`<=,@])(?:[^\s?#'"`()[\]{}<>]*\/[^\s?#'"`()[\]{}<>]*|[^\s?#'"`()[\]{}<>]*(?=[?#][^\s=]*=)))[?#]\S*?(?=[)\]'".,;!]*(?:\s|$))/gi
// A frame's address: a scheme or a relative path ("/", "./", "../", "//host" of code named by //# sourceURL=),
// and no space. A line matching a frame's shape with anything else is text.
const FRAME_ADDRESS = /^(?:[a-z][a-z0-9+.-]*:|\.{0,2}\/)\S*$/i
const RELATIVE = /^\.{0,2}\//
// V8's name of an anonymous function: "<anonymous>", "new <anonymous>", or the object it was called on before it
// ("HTMLButtonElement.<anonymous>"). The same for every such function of that object, so it names none.
const ANONYMOUS = /(?:^|[\s.])<anonymous>$/
const ADDRESS = /^([a-z][a-z0-9+.-]*:\/\/)(?:[^/?#]*@)?([^/?#@\\\s]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#|$)/i

/** A stack read for sending: its text without queries and its frames, crash site first. */
export interface ParsedStack {
  text: string
  frames: StackFrame[]
}

/** `text` with the query and fragment of every address in it removed. */
export function noQuery(text: string): string {
  return text.replace(QUERY, "$1")
}

/**
 * Reads `stack` as thrown with `type` and `message`. `pageUrl` is the page's address: a relative frame is
 * resolved against it, and a frame is the game's own code when its script is on the page's host, its parent
 * or a subdomain, and not a browser extension's.
 */
export function parseStack(stack: string, type: string, message: string, pageUrl: string): ParsedStack {
  stack = shortLines(stack).slice(0, MAX_STACK)
  const header = headerLength(stack, type, message)
  const lines = stack.slice(header).split("\n")
  const format = lines.some((line) => V8_FRAME.test(line)) ? V8_FRAME : GECKO_FRAME
  const body = lines.map((line) => noFrameQuery(line, format)).join("\n")
  const frames: StackFrame[] = []
  for (const line of body.split("\n")) {
    if (frames.length >= MAX_FRAMES) break
    const match = format.exec(line)
    if (match && FRAME_ADDRESS.test(match[2]!)) frames.push(frameOf(match[1], match[2]!, match[3]!, match[4]!, pageUrl))
  }
  return { text: noQuery(stack.slice(0, header)) + body, frames }
}

/** `text` with every line cut to {@link MAX_LINE}: what may be read for addresses and frames. */
export function shortLines(text: string): string {
  if (text.length <= MAX_LINE) return text
  return text.split("\n").map((line) => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line)).join("\n")
}

/** One frame for a script address and position without a stack, as an `ErrorEvent` gives them. */
export function frameAt(address: string, line: number, column: number, pageUrl: string): StackFrame {
  return frameOf("", address, String(line), String(column), pageUrl)
}

/** True when every frame is a browser extension's: the error is not the game's. */
export function onlyExtensions(frames: readonly StackFrame[]): boolean {
  return frames.length > 0 && frames.every((frame) => EXTENSION.test(frame.module || ""))
}

// A line of a stack under its header: a frame of the stack's own format loses its address's query and keeps
// the line and column, every other line is text.
function noFrameQuery(line: string, format: RegExp): string {
  const match = format.exec(line)
  if (!match || !FRAME_ADDRESS.test(match[2]!)) return noQuery(line)
  const end = line.lastIndexOf(`:${match[3]}:${match[4]}`)
  const start = end - match[2]!.length
  return noQuery(line.slice(0, start)) + match[2]!.split(/[?#]/)[0] + line.slice(end)
}

// How long a V8 stack's header is, the error's "type: message" its first line or lines: as the error was
// made, or up to the first frame when the message changed since. 0 for Firefox and Safari, which have none.
function headerLength(stack: string, type: string, message: string): number {
  for (const head of [`${type}: ${message}`, message, type]) {
    if (head && stack.slice(0, head.length) === head && (stack.length === head.length || stack.charAt(head.length) === "\n")) {
      return head.length
    }
  }
  const lines = stack.split("\n")
  for (let j = 0, at = 0; j < lines.length; at += lines[j]!.length + 1, j++) {
    if (V8_FRAME.test(lines[j]!)) return j === 0 ? 0 : at - 1
  }
  return 0
}

function frameOf(name: string | undefined, address: string, line: string, column: string, pageUrl: string): StackFrame {
  const clean = absolute(address.split(/[?#]/)[0]!, pageUrl)
  const parts = ADDRESS.exec(clean)
  const host = parts && /^https?:/i.test(parts[1]!) ? parts[2]!.replace(/:\d+$/, "").toLowerCase() : null
  return {
    function: name && !ANONYMOUS.test(name) ? name : "",
    module: clean,
    file: clean.slice(clean.lastIndexOf("/") + 1),
    line: Number(line),
    column: Number(column),
    in_app: !EXTENSION.test(clean) && host !== null && sameSite(host, pageUrl),
  }
}

// A relative address as the page resolves it, so its host says whose script it is ("//cdn.other.test/...").
function absolute(address: string, pageUrl: string): string {
  if (!RELATIVE.test(address)) return address
  try {
    return new URL(address, pageUrl).href
  } catch {
    return address
  }
}

function sameSite(host: string, pageUrl: string): boolean {
  let here: string
  try {
    here = new URL(pageUrl).hostname.toLowerCase()
  } catch {
    return false
  }
  if (!here) return false
  return host === here || host.endsWith(`.${here}`) || here.endsWith(`.${host}`)
}
