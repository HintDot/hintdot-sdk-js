import type { ConsoleKind, HintDotClient } from "../core/client"
import { reportRank, type HintDotReportLevel } from "../core/config"
import { MAX_LINE, frameAt } from "../core/stack"

/* What nobody can act on: a script from another origin without crossorigin, and the ResizeObserver loop. */
const NOISE = /^(?:Uncaught )?(?:Script error\.?|ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)\.?)$/

/** The type, message and stack of a thrown value: an Error's own, or the value as text under `fallbackType`. */
export function describe(thrown: unknown, fallbackType: string, fallbackMessage = ""): { type: string; message: string; stack: string } {
  const error = thrown as { name?: unknown; message?: unknown; stack?: unknown } | null | undefined
  const isError = thrown instanceof Error
    || (!!error && typeof error === "object" && typeof error.message === "string" && typeof error.name === "string")
  if (isError) {
    return {
      type: String(error!.name || fallbackType),
      message: String(error!.message ?? ""),
      stack: typeof error!.stack === "string" ? error!.stack : "",
    }
  }
  if (thrown === undefined || thrown === null) return { type: fallbackType, message: fallbackMessage, stack: "" }
  if (typeof thrown !== "object") return { type: fallbackType, message: safeString(thrown), stack: "" }
  /*
   * Any other object (`reject({ code: 1 })`): named by its class, if it has one of its own, and told by its
   * message, or by its own text, or as JSON. "[object Object]" would put every such error in one group.
   */
  const value = thrown as { message?: unknown; stack?: unknown }
  const type = className(thrown) ?? fallbackType
  if (typeof value.message === "string") {
    return { type, message: value.message, stack: typeof value.stack === "string" ? value.stack : "" }
  }
  const own = safeString(thrown)
  return { type, message: own.startsWith("[object ") ? text(thrown) : own, stack: "" }
}

/* The name of the object's own class: none for a plain object, an array or one without a prototype. */
function className(value: object): string | null {
  const made = (Object.getPrototypeOf(value) as { constructor?: unknown } | null)?.constructor
  if (typeof made !== "function" || made === Object || made === Array || !made.name) return null
  return made.name
}

/* `String(value)`, or "[object Object]" for a value it throws for (an object without a prototype). */
function safeString(value: unknown): string {
  try {
    return String(value)
  } catch {
    return "[object Object]"
  }
}

/** Reports a thrown value the game caught itself, or one the page did not catch. Never throws. */
export function reportThrown(client: HintDotClient, thrown: unknown, fallbackType: string, fallbackMessage = "",
  file?: string, line?: number, column?: number): void {
  try {
    const { type, message, stack } = describe(thrown, fallbackType, fallbackMessage)
    if (NOISE.test(message)) return
    if (!message && !stack) return
    client.addLogLine(message ? `${type}: ${message}` : type)
    const fallback = !stack && file ? [frameAt(file, line ?? 0, column ?? 0, location.href)] : []
    client.reportError(type, message, stack, fallback)
  } catch {
    /* Analytics never breaks the game. */
  }
}

/** Reports uncaught errors and unhandled promise rejections. Returns the function that stops it. */
export function hookErrors(client: HintDotClient): () => void {
  const onError = (event: Event) => {
    /* A resource that failed to load fires 'error' on its element, not as an ErrorEvent. */
    if (typeof ErrorEvent !== "function" || !(event instanceof ErrorEvent)) return
    reportThrown(client, event.error, "Error", event.message, event.filename, event.lineno, event.colno)
  }
  const onRejection = (event: PromiseRejectionEvent) => reportThrown(client, event.reason, "UnhandledRejection")
  window.addEventListener("error", onError)
  window.addEventListener("unhandledrejection", onRejection)
  return () => {
    window.removeEventListener("error", onError)
    window.removeEventListener("unhandledrejection", onRejection)
  }
}

type ConsoleMethod = (...args: unknown[]) => void

/**
 * Reports the console lines the report level takes: `console.error` from `errors`, `console.warn` from
 * `warnings`, `console.log`, `info` and `debug` from `logs`. Every line, reported or not, is kept for a player's
 * message that attaches the log ({@link HintDotClient.addLogLine}). The game's call goes through first and as it
 * was. The SDK's own lines are written with the original methods and never reported or kept. Returns the function
 * that puts the original methods back.
 */
export function hookConsole(client: HintDotClient, level: HintDotReportLevel): () => void {
  const rank = reportRank[level]
  const wrapped: [keyof Console, ConsoleKind, boolean][] = [
    ["error", "error", rank >= reportRank.errors],
    ["warn", "warn", rank >= reportRank.warnings],
    ["log", "log", rank >= reportRank.logs],
    ["info", "log", rank >= reportRank.logs],
    ["debug", "log", rank >= reportRank.logs],
  ]
  const originals: [keyof Console, ConsoleMethod][] = []
  let reporting = false
  for (const [method, kind, reported] of wrapped) {
    const original = console[method] as ConsoleMethod | undefined
    if (typeof original !== "function") continue
    originals.push([method, original])
    ;(console as unknown as Record<string, ConsoleMethod>)[method] = function (this: unknown, ...args: unknown[]) {
      original.apply(this, args)
      if (reporting) return
      reporting = true
      try {
        const line = args.map(text).join(" ")
        client.addLogLine(line)
        if (reported) {
          const thrown = args.find((arg) => arg instanceof Error) as Error | undefined
          client.reportLog(kind, line, thrown?.stack ?? callerStack())
        }
      } catch {
        /* Analytics never breaks the game. */
      } finally {
        reporting = false
      }
    }
  }
  return () => {
    for (const [method, original] of originals) (console as unknown as Record<string, ConsoleMethod>)[method] = original
  }
}

/* The stack of the console call, without the SDK's own frame. */
function callerStack(): string {
  const stack = new Error().stack ?? ""
  const lines = stack.split("\n")
  /* V8 starts with "Error", then this function and the wrapper; Firefox and Safari start with the frames. */
  return (lines[0]?.startsWith("Error") ? lines.slice(3) : lines.slice(2)).join("\n")
}

/*
 * A console argument as text, JSON for an object, read only up to about `MAX_LINE` characters: past them a
 * value is left out unread and a long array or object is cut, so a game logging its whole level every frame
 * pays for a line's worth. What is left out lies past the part that can be sent.
 */
function text(arg: unknown): string {
  if (typeof arg === "string") return arg
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`
  let budget = MAX_LINE
  try {
    const json = JSON.stringify(arg, (key: string, value: unknown) => {
      if (budget <= 0) return undefined
      budget -= key.length + 2
      if (value === null || typeof value !== "object") {
        budget -= String(value).length
        return value
      }
      /* An element takes at least 2 characters ("0,"), an entry at least 5 ('"":0,'): the rest is past the budget. */
      const elements = Math.max(Math.ceil(budget / 2), 0)
      if (Array.isArray(value)) return value.length > elements ? value.slice(0, elements) : value
      const entries = Math.max(Math.ceil(budget / 5), 0)
      const keys = Object.keys(value)
      if (keys.length <= entries || typeof (value as { toJSON?: unknown }).toJSON === "function") return value
      const some: Record<string, unknown> = {}
      for (const name of keys.slice(0, entries)) some[name] = (value as Record<string, unknown>)[name]
      return some
    })
    return json === undefined ? safeString(arg) : json
  } catch {
    return safeString(arg)
  }
}
