// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HintDot as HintDotApi } from "../../src/browser/hintdot"

type Sent = { name: string; event_id: string; props: Record<string, unknown>; install_id?: string; frames?: unknown[] }

let fetchMock: ReturnType<typeof vi.fn>
let HintDot: typeof HintDotApi

/* Every event the page sent, in order. */
function sent(): Sent[] {
  return fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/v1/events"))
    .flatMap(([, init]) => (JSON.parse((init as RequestInit).body as string) as { events: Sent[] }).events)
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
  localStorage.clear()
  fetchMock = vi.fn(async () => ({ status: 202, text: async () => "", headers: { get: () => null } }))
  vi.stubGlobal("fetch", fetchMock)
  vi.stubGlobal("requestAnimationFrame", () => 0)
  vi.resetModules()
  HintDot = (await import("../../src/browser/hintdot")).HintDot
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("HintDot in a page", () => {
  /* Scenario A1. */
  it("calls before init are kept and run after it", async () => {
    HintDot.track("before_init")
    HintDot.init({ apiKey: "hd_test", mode: "anonymous", debug: false })
    HintDot.flush()
    await settle()
    expect(sent().map((e) => e.name)).toEqual(["session_start", "before_init"])
  })

  /* Scenarios B2 and B15: the page's own clock, read at the call and not at init. */
  it("gameReady before init keeps its own time", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1500)
    HintDot.gameReady()
    now.mockReturnValue(9000)
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    HintDot.gameReady()
    HintDot.flush()
    await settle()
    window.dispatchEvent(new Event("pagehide"))
    await settle()

    /* Pages of earlier tests still listen on this window: their sessions end too. */
    const events = sent() as (Sent & { session_id: string })[]
    const start = events.find((e) => e.name === "session_start")!
    const end = events.find((e) => e.name === "session_end" && e.session_id === start.session_id)!
    expect(end.props).toMatchObject({ start_stage: 3, start_ready_ms: 1500 })
  })

  /* Scenario A2. */
  it("init without a key logs and stays off, a second init is ignored", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.resetModules()
    return import("../../src/browser/hintdot").then(({ HintDot: fresh }) => {
      fresh.init({ apiKey: "" })
      expect(fresh.isInitialized).toBe(false)
      fresh.init({ apiKey: "hd_a", mode: "anonymous" })
      fresh.init({ apiKey: "hd_b" })
      expect(fresh.isInitialized).toBe(true)
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
        "[HintDot] HintDot.init needs an apiKey: the SDK stays off.",
        "[HintDot] HintDot.init was called again: the first call's settings stay.",
      ])
    })
  })

  /* Scenario A4. */
  it("reports uncaught errors and rejections, and the page's own handlers still run", async () => {
    const own = vi.fn()
    window.addEventListener("error", own)
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    const error = new TypeError("hp is undefined")
    error.stack = `TypeError: hp is undefined\n    at Enemy.hit (${location.origin}/game.js:3:9)`
    window.dispatchEvent(new ErrorEvent("error", { error, message: error.message }))
    const rejection = new Event("unhandledrejection")
    Object.defineProperty(rejection, "reason", { value: "save failed" })
    window.dispatchEvent(rejection)
    window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }))
    HintDot.flush()
    await settle()

    const errors = sent().filter((e) => e.name === "error")
    expect(errors.map((e) => e.props)).toEqual([
      { message: "hp is undefined", type: "TypeError" },
      { message: "save failed", type: "UnhandledRejection" },
    ])
    expect(errors[0]!.frames).toHaveLength(1)
    expect(own).toHaveBeenCalled()
    window.removeEventListener("error", own)
  })

  /* Scenario E8, E11. */
  it("sends the game's console warnings, never the SDK's own lines", async () => {
    const original = console.warn
    const quiet = vi.fn()
    console.warn = quiet
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    console.warn("Texture missing: hero.png")
    HintDot.track("not a valid name")
    HintDot.flush()
    await settle()
    console.warn = original

    const warnings = sent().filter((e) => e.name === "warning")
    expect(warnings.map((e) => e.props.message)).toEqual(["Texture missing: hero.png"])
    expect(quiet).toHaveBeenCalledWith("Texture missing: hero.png")
  })

  /* Scenario P5: every console line is kept for a message that attaches the log, the SDK's own are not. */
  it("keeps the game's console lines for a message's attached log", async () => {
    const original = console.log
    console.log = vi.fn()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    console.log("Loaded level", 3)
    HintDot.track("not a valid name")
    HintDot.sendFeedback("Stuck on level 3", "bug", { level: 3 }, true)
    await settle()
    console.log = original

    const message = sent().find((e) => e.name === "feedback") as Sent & { text?: string; log?: string }
    expect(message.text).toBe("Stuck on level 3")
    expect(message.props).toEqual({ level: 3, category: "bug" })
    expect(message.log).toBe("Loaded level 3")
  })

  /* Scenario P5: an uncaught error is kept for a message's attached log too. */
  it("keeps an uncaught error for a message's attached log", async () => {
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    const error = new TypeError("hp is undefined")
    error.stack = `TypeError: hp is undefined\n    at Enemy.hit (${location.origin}/game.js:3:9)`
    window.dispatchEvent(new ErrorEvent("error", { error, message: error.message }))
    HintDot.sendFeedback("It broke", "bug", null, true)
    await settle()

    const message = sent().find((e) => e.name === "feedback") as Sent & { log?: string }
    expect(message.log).toContain("TypeError: hp is undefined")
  })

  /* Scenario E12. */
  it("a console line with a large object reads only as much of it as can be sent", async () => {
    const original = console.warn
    console.warn = vi.fn()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    let reads = 0
    const tiles = Array.from({ length: 10_000 }, (_, i) => ({ get id() { reads++; return i } }))
    console.warn("Map loaded:", { tiles })
    HintDot.flush()
    await settle()
    console.warn = original

    expect(reads, "a game may log its whole level every frame").toBeLessThan(1_000)
    const [warning] = sent().filter((e) => e.name === "warning")
    expect(warning!.props.message).toMatch(/^Map loaded: \{"tiles":\[\{"id":0\},\{"id":1\}/)
  })

  /* Scenario E12. */
  it("a console object with many keys or its own toJSON, and several arguments, are read as far as can be sent", async () => {
    const original = console.warn
    console.warn = vi.fn()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous", reportLevel: "warnings" })
    let reads = 0
    const wide: Record<string, number> = {}
    for (let i = 0; i < 10_000; i++) Object.defineProperty(wide, `k${i}`, { enumerable: true, get: () => (reads++, i) })
    console.warn("Wide:", wide)
    console.warn("Stamp:", { toJSON: () => "2026-12-13" })
    console.warn("Pair:", { a: 1 }, "and", [2, 3])
    HintDot.flush()
    await settle()
    console.warn = original

    expect(reads).toBeLessThan(300)
    const messages = sent().filter((e) => e.name === "warning").map((e) => e.props.message as string)
    expect(messages[0]).toMatch(/^Wide: \{"k0":0,"k1":1,/)
    expect(messages.slice(1)).toEqual(['Stamp: "2026-12-13"', 'Pair: {"a":1} and [2,3]'])
  })

  /* Scenario A7. */
  it("a hidden tab says so and sends at once", async () => {
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    await settle()
    fetchMock.mockClear()
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
    await settle()
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })

    const beat = sent().find((e) => e.name === "heartbeat")!
    expect(beat.props.focused).toBe(false)
  })

  /* Scenario A3. */
  /* Scenario F7. */
  it("collectFps manual counts the game's own frames, not the browser's", async () => {
    const raf = vi.fn(() => 0)
    vi.stubGlobal("requestAnimationFrame", raf)
    /* jsdom's page has no focus: frames of an unfocused game are left out. */
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
    HintDot.init({ apiKey: "hd_test", mode: "anonymous", collectFps: "manual" })
    await settle()
    /* A game capped at 30 FPS on a 60 Hz screen: 3 whole seconds of its frames. */
    for (let i = 0; i < 4 * 30; i++) {
      HintDot.frame()
      await vi.advanceTimersByTimeAsync(1000 / 30)
    }
    window.dispatchEvent(new Event("pagehide"))
    await settle()

    expect(raf, "the SDK runs no frame loop of its own").not.toHaveBeenCalled()
    /* Pages of earlier tests still listen on this window: their sessions end too. */
    const events = sent() as (Sent & { session_id: string })[]
    const start = events.find((e) => e.name === "session_start")!
    const end = events.find((e) => e.name === "session_end" && e.session_id === start.session_id)!
    expect(end.props).toMatchObject({ fps_median: 30 })
  })

  /* Scenario F7. */
  it("HintDot.frame without collectFps manual is ignored with one warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.resetModules()
    const { HintDot: fresh } = await import("../../src/browser/hintdot")
    fresh.init({ apiKey: "hd_test", mode: "anonymous" })
    fresh.frame()
    fresh.frame()
    await settle()
    expect(warn.mock.calls.filter(([m]) => String(m).includes("HintDot.frame"))).toHaveLength(1)
  })

  it("leaving the page ends the session and sends it at once, a page kept in the cache only pauses", async () => {
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    await settle()
    const cached = new Event("pagehide") as PageTransitionEvent
    Object.defineProperty(cached, "persisted", { value: true })
    window.dispatchEvent(cached)
    await settle()
    expect(sent().map((e) => e.name)).not.toContain("session_end")

    window.dispatchEvent(new Event("pagehide"))
    await settle()
    const end = sent().find((e) => e.name === "session_end")!
    expect(end.props.reason).toBe("quit")
    const lastCall = fetchMock.mock.calls.at(-1)![1] as RequestInit
    expect(lastCall.keepalive).toBe(true)
    expect(lastCall.headers).toEqual({ "Content-Type": "text/plain" })
  })

  /* Scenario T4. */
  it("a no written by another tab stops this one", async () => {
    HintDot.init({ apiKey: "hd_test", mode: "full" })
    HintDot.setConsent(true)
    await settle()
    /* The answers have a key of their own, which only an answer writes. */
    const key = Object.keys(localStorage).find((k) => k.endsWith(".consent"))!
    localStorage.setItem(key, JSON.stringify({ consent: "denied", optedOut: false, installId: null }))
    window.dispatchEvent(new StorageEvent("storage", { key }))
    expect(HintDot.consent).toBe("denied")
    fetchMock.mockClear()
    HintDot.track("after_no")
    HintDot.flush()
    await settle()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("levels go through the recommended events with the SDK's counts", async () => {
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    HintDot.levelStart("1-1")
    HintDot.levelComplete("1-1", 42.5)
    HintDot.levelStart("1-1")
    HintDot.levelFail("1-1", "fell")
    /* A level event goes with the next tick, a second away. */
    await vi.advanceTimersByTimeAsync(1000)
    const levels = sent().filter((e) => e.name.startsWith("level_")).map((e) => e.props)
    expect(levels).toEqual([
      { level: "1-1", attempt: 1, passes: 0 },
      { level: "1-1", time_sec: 42.5, attempt: 1, passes: 0 },
      { level: "1-1", attempt: 2, passes: 1 },
      { level: "1-1", reason: "fell", attempt: 2, passes: 1 },
    ])
  })
})

/* A JPEG header that declares `width` x `height`, with `mark` to tell pictures apart. */
function jpegBytes(width: number, height: number, mark: number): number[] {
  return [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, mark, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff,
    width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9]
}

/*
 * jsdom draws nothing: a 2D context that records calls, and a toDataURL that makes a JPEG header of the canvas's size,
 * marked by its `data-mark` (1 when none). A canvas marked "taint" throws as one holding another site's picture.
 */
function fakeCanvas(): { drawn: unknown[][] } {
  const drawn: unknown[][] = []
  const context = { fillStyle: "", fillRect() {}, drawImage: (...args: unknown[]) => drawn.push(args) }
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (this: HTMLCanvasElement) {
    if (this.dataset.mark === "taint") throw new DOMException("The canvas has been tainted", "SecurityError")
    return `data:image/jpeg;base64,${btoa(String.fromCharCode(...jpegBytes(this.width, this.height, Number(this.dataset.mark ?? 1))))}`
  })
  return { drawn }
}

/* A console.warn spy the SDK's log sees: it binds the console when it is imported. */
async function watchWarnings(): Promise<{ mock: { calls: unknown[][] } }> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.resetModules()
  HintDot = (await import("../../src/browser/hintdot")).HintDot
  return warn
}

/* The screenshots the page posted: their address, key and bytes. */
async function uploads(): Promise<{ url: string; key: string; bytes: number[] }[]> {
  const calls = fetchMock.mock.calls.filter(([url]) => String(url).includes("/screenshot"))
  return Promise.all(calls.map(async ([url, init]) => ({
    url: String(url),
    key: ((init as RequestInit).headers as Record<string, string>)["X-Api-Key"]!,
    bytes: [...new Uint8Array(await ((init as RequestInit).body as Blob).arrayBuffer())],
  })))
}

describe("feedback screenshots in a page", () => {
  /* Scenario P11, P13: the browser's capture, scaled, and its upload after the message. */
  it("a capture of the game's canvas goes after its message, scaled to the long side", async () => {
    const { drawn } = fakeCanvas()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous", endpoint: "https://api.example.test" })
    const game = document.createElement("canvas")
    game.width = 2560
    game.height = 1440

    const preview = HintDot.captureFeedbackScreenshot(game)
    expect(preview && [preview.width, preview.height], "medium: 1280 on the long side").toEqual([1280, 720])
    expect(drawn[0]![0]).toBe(game)
    HintDot.sendFeedback("The boss froze", "bug", null, false, true)
    await settle()
    await settle()

    const message = sent().find((e) => e.name === "feedback")!
    expect(await uploads()).toEqual([{
      url: `https://api.example.test/v1/feedback/${message.event_id}/screenshot`,
      key: "hd_test",
      bytes: jpegBytes(1280, 720, 1),
    }])
  })

  /* Scenario P34. */
  it("a discard drops the picture the page took, and does nothing before init", async () => {
    fakeCanvas()
    HintDot.discardFeedback()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    HintDot.captureFeedbackScreenshot(document.createElement("canvas"))
    HintDot.discardFeedback()
    HintDot.sendFeedback("Later", "bug", null, false, true)
    await settle()
    await settle()

    expect(sent().some((e) => e.name === "feedback")).toBe(true)
    expect(await uploads()).toEqual([])
  })

  /* Scenario P17. */
  it("a page without a canvas takes no picture, and the message goes alone", async () => {
    const warn = await watchWarnings()
    expect(HintDot.captureFeedbackScreenshot(), "before init").toBeNull()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    expect(HintDot.captureFeedbackScreenshot()).toBeNull()
    HintDot.sendFeedback("No canvas here", "bug", null, false, true)
    await settle()
    await settle()

    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      "[HintDot] HintDot.captureFeedbackScreenshot was called before HintDot.init: no picture is taken.",
      "[HintDot] A feedback screenshot was not taken: the page has no canvas.",
    ])
    expect(sent().some((e) => e.name === "feedback")).toBe(true)
    expect(await uploads()).toEqual([])
  })

  /* Scenario P22. */
  it("an edited picture replaces the kept one, and the original is not sent", async () => {
    fakeCanvas()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    const game = document.createElement("canvas")
    HintDot.captureFeedbackScreenshot(game)
    const edited = document.createElement("canvas")
    edited.dataset.mark = "2"
    HintDot.setFeedbackScreenshot(edited)
    HintDot.sendFeedback("Marked", "bug", null, false, true)
    await settle()
    await settle()
    expect((await uploads()).map((u) => u.bytes)).toEqual([jpegBytes(300, 150, 2)])
  })

  /* Scenario P22: null drops the picture, and an edit that cannot be encoded drops it with a warning. */
  it.each(["null", "taint"])("an edit that is %s drops the picture, never sends the original", async (how) => {
    fakeCanvas()
    const warn = await watchWarnings()
    HintDot.init({ apiKey: "hd_test", mode: "anonymous" })
    HintDot.captureFeedbackScreenshot(document.createElement("canvas"))
    const edited = document.createElement("canvas")
    edited.dataset.mark = "taint"
    HintDot.setFeedbackScreenshot(how === "null" ? null : edited)
    HintDot.sendFeedback("Marked", "bug", null, false, true)
    await settle()
    await settle()

    expect(await uploads()).toEqual([])
    expect(sent().some((e) => e.name === "feedback"), "the message still goes").toBe(true)
    expect(warn.mock.calls.some((c) => String(c[0]).includes("could not be encoded"))).toBe(how === "taint")
  })
})
