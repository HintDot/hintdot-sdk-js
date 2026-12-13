import { describe, expect, it } from "vitest"
import { ErrorFilter, ErrorKey, type StackFrame } from "../../src/core/errors"
import { EventRules, checkEvent } from "../../src/core/rules"
import { rig, sendNow } from "./fakes"

const PAGE = "https://game.example.test"

function chromeStack(type: string, message: string, ...frames: string[]) {
  return [`${type}: ${message}`, ...frames.map((frame) => `    at ${frame}`)].join("\n")
}

async function errorEvents(r: ReturnType<typeof rig>) {
  await sendNow(r.client)
  return r.transport.events().filter((e) => e.name === "error" || e.name === "warning" || e.name === "log")
}

describe("errors", () => {
  /* Scenario E1. */
  it("a stack becomes frames, the game's own code in-app", async () => {
    const r = rig()
    r.client.reportError("TypeError", "x is undefined", chromeStack("TypeError", "x is undefined",
      `Player.update (${PAGE}/game.js?v=3:10:5)`, "https://cdn.vendor.test/phaser.min.js:1:200"))
    const [event] = await errorEvents(r)
    expect(event!.props).toEqual({ message: "x is undefined", type: "TypeError" })
    expect(event!.stack).toBe(chromeStack("TypeError", "x is undefined", `Player.update (${PAGE}/game.js:10:5)`,
      "https://cdn.vendor.test/phaser.min.js:1:200"))
    expect(event!.frames).toEqual([
      { function: "Player.update", module: `${PAGE}/game.js`, file: "game.js", line: 10, column: 5, in_app: true },
      { function: "", module: "https://cdn.vendor.test/phaser.min.js", file: "phaser.min.js", line: 1, column: 200, in_app: false },
    ])
  })

  /* Scenario E2. */
  it("one error per type and first in-app frame per session, whatever its message", async () => {
    const r = rig()
    for (const index of [1, 2, 3]) {
      r.client.reportError("RangeError", `index ${index}`, chromeStack("RangeError", `index ${index}`, `tile (${PAGE}/map.js:4:2)`))
    }
    r.client.reportError("RangeError", "other", chromeStack("RangeError", "other", `other (${PAGE}/map.js:9:2)`))
    expect(await errorEvents(r)).toHaveLength(2)

    r.clock.advance(31 * 60_000)
    r.client.reportError("RangeError", "index 4", chromeStack("RangeError", "index 4", `tile (${PAGE}/map.js:4:2)`))
    expect(await errorEvents(r), "a new session reports it again").toHaveLength(3)
  })

  /* Scenario E3. */
  it("the message key masks quoted text, ids and numbers as the server does", () => {
    expect(ErrorKey.message(`Cannot read 'hp' of enemy 0x1F at 12.5 for "bob" 123e4567-e89b-12d3-a456-426614174000`))
      .toBe("Cannot read '*' of enemy * at # for '*' *")
  })

  /* Scenario E4. */
  it("at most 50 distinct errors per session", () => {
    const filter = new ErrorFilter()
    let admitted = 0
    for (let i = 0; i < 60; i++) if (filter.admit("E", `m${"abcdefghij"[i % 10]}${"klmnopqrst"[Math.floor(i / 10)]}`, [])) admitted++
    expect(admitted).toBe(ErrorFilter.maxPerSession)
  })

  /* Scenario E5. */
  it("errors can be switched off", async () => {
    const r = rig({ reportLevel: "none" })
    r.client.reportError("Error", "boom", "")
    r.client.reportLog("error", "logged", "")
    expect(await errorEvents(r)).toEqual([])
  })

  /* Scenario E6. */
  it("a long stack is cut at the limit and a deep one stops at 50 frames", async () => {
    const r = rig()
    const frames = Array.from({ length: 400 }, (_, i) => `f${i} (${PAGE}/deep.js:${i + 1}:1)`)
    r.client.reportError("RangeError", "Maximum call stack size exceeded", chromeStack("RangeError", "Maximum call stack size exceeded", ...frames))
    const [event] = await errorEvents(r)
    expect((event!.stack as string).length).toBeLessThanOrEqual(EventRules.maxStackLength)
    expect(event!.frames as StackFrame[]).toHaveLength(50)
  })

  /* Scenario E7. */
  it("no query or fragment of an address is sent, in the message or the stack", async () => {
    const r = rig()
    const message = "Failed to load https://api.example.test/save?token=s3cret"
    r.client.reportError("Error", message, chromeStack("Error", message, `save (${PAGE}/game.js?token=s3cret#x:1:2)`))
    const [event] = await errorEvents(r)
    expect(JSON.stringify(event)).not.toContain("s3cret")
  })

  /* Scenario E8. */
  it("console lines by the report level: errors, then warnings, then every line", async () => {
    for (const [level, expected] of [
      ["exceptions", []], ["errors", ["error"]], ["warnings", ["error", "warning"]], ["logs", ["error", "warning", "log"]],
    ] as const) {
      const r = rig({ reportLevel: level })
      r.client.reportLog("error", "logged error", "")
      r.client.reportLog("warn", "a warning", "")
      r.client.reportLog("log", "a line", "")
      expect((await errorEvents(r)).map((e) => e.name), level).toEqual(expected)
    }
  })

  /* Scenario E9. */
  it("a console line is told apart by its masked message, not its frame", async () => {
    const r = rig()
    r.client.reportLog("warn", "Texture 12 missing", chromeStack("Error", "", `load (${PAGE}/a.js:1:1)`))
    r.client.reportLog("warn", "Texture 13 missing", chromeStack("Error", "", `load (${PAGE}/a.js:1:1)`))
    r.client.reportLog("warn", "Sound failed", chromeStack("Error", "", `load (${PAGE}/a.js:1:1)`))
    expect((await errorEvents(r)).map((e) => (e.props as { message: string }).message)).toEqual(["Texture 12 missing", "Sound failed"])
  })

  /* Scenario E10. */
  it("warnings and other lines have caps of their own", async () => {
    const r = rig({ reportLevel: "logs" })
    for (let i = 0; i < 60; i++) r.client.reportLog("warn", `w ${"abcdefghij"[i % 10]}${"klmnop"[Math.floor(i / 10)]}`, "")
    r.client.reportError("Error", "still reported", "")
    const events = await errorEvents(r)
    expect(events.filter((e) => e.name === "warning")).toHaveLength(50)
    expect(events.filter((e) => e.name === "error")).toHaveLength(1)
  })

  /* An error only in browser extensions is not the game's. */
  it("an error raised only in browser extensions is dropped", async () => {
    const r = rig()
    r.client.reportError("Error", "boom", chromeStack("Error", "boom", "x (chrome-extension://abc/content.js:1:2)"))
    expect(await errorEvents(r)).toEqual([])
  })
})

describe("the server's rules", () => {
  /* Scenario R1. */
  it("a bad event name or key is a warning, not an event", async () => {
    const r = rig()
    r.client.track("has space")
    r.client.track("ok", { "bad key": 1 })
    r.client.track("x".repeat(65))
    await sendNow(r.client)
    expect(r.transport.names()).toEqual(["session_start"])
    expect(r.log.warnings).toHaveLength(3)
  })

  /* Scenario R2. */
  it("long text is cut, nested values become text, non-finite numbers become null", () => {
    const check = checkEvent("e", { long: "x".repeat(300), nested: { a: [1, 2] }, nan: Number.NaN, inf: Infinity, ok: 1.5, flag: true })
    expect(check.props).toEqual({ long: "x".repeat(256), nested: '{"a":[1,2]}', nan: null, inf: null, ok: 1.5, flag: true })
    const many: Record<string, number> = {}
    for (let i = 0; i < 31; i++) many[`k${i}`] = i
    expect(checkEvent("e", many).problem).toContain("31 properties")
  })

  /* Scenario A2. */
  it("construction refuses a missing key or endpoint, and nothing else throws", () => {
    expect(() => rig({ apiKey: "" }, { start: false })).toThrow()
    expect(() => rig({ endpoint: "" }, { start: false })).toThrow()
    const r = rig()
    expect(() => r.client.track(undefined as unknown as string, 5 as unknown as Record<string, unknown>)).not.toThrow()
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => r.client.track("cyclic", { cyclic })).not.toThrow()
  })
})
