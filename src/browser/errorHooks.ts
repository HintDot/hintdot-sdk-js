import type { ConsoleKind, HintDotClient } from "../core/client"
import { reportRank, type HintDotReportLevel } from "../core/config"
import { frameAt } from "../core/stack"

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
  const message = thrown === undefined || thrown === null ? fallbackMessage : String(thrown)
  return { type: fallbackType, message, stack: "" }
}

/** Reports a thrown value the game caught itself, or one the page did not catch. Never throws. */
export function reportThrown(client: HintDotClient, thrown: unknown, fallbackType: string, fallbackMessage = "",
  file?: string, line?: number, column?: number): void {
  try {
    const { type, message, stack } = describe(thrown, fallbackType, fallbackMessage)
    if (NOISE.test(message)) return
    if (!message && !stack) return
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
 * `warnings`, `console.log`, `info` and `debug` from `logs`. The game's call goes through first and as it was.
 * The SDK's own lines are written with the original methods and never reported. Returns the function that
 * puts the original methods back.
 */
export function hookConsole(client: HintDotClient, level: HintDotReportLevel): () => void {
  const rank = reportRank[level]
  const wrapped: [keyof Console, ConsoleKind][] = []
  if (rank >= reportRank.errors) wrapped.push(["error", "error"])
  if (rank >= reportRank.warnings) wrapped.push(["warn", "warn"])
  if (rank >= reportRank.logs) wrapped.push(["log", "log"], ["info", "log"], ["debug", "log"])
  const originals: [keyof Console, ConsoleMethod][] = []
  let reporting = false
  for (const [method, kind] of wrapped) {
    const original = console[method] as ConsoleMethod | undefined
    if (typeof original !== "function") continue
    originals.push([method, original])
    ;(console as unknown as Record<string, ConsoleMethod>)[method] = function (this: unknown, ...args: unknown[]) {
      original.apply(this, args)
      if (reporting) return
      reporting = true
      try {
        const thrown = args.find((arg) => arg instanceof Error) as Error | undefined
        const stack = thrown?.stack ?? callerStack()
        client.reportLog(kind, args.map(text).join(" "), stack)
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

function text(arg: unknown): string {
  if (typeof arg === "string") return arg
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`
  try {
    const json = JSON.stringify(arg)
    return json === undefined ? String(arg) : json
  } catch {
    return String(arg)
  }
}
