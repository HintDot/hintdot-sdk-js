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

/* The counts sent so far: the error's event id and the total. */
function repeats(r: ReturnType<typeof rig>) {
  return r.transport.events().filter((e) => e.name === "error_repeat").map((e) => [e.error_event_id, e.repeats])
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

  /*
   * Scenario E3. Without a named frame of the game's, the key is the file of its first frame and the message with
   * quoted text kept: a JavaScript message names what failed in quotes, and V8 leaves many functions unnamed.
   */
  it("an error without a named frame is told apart by its file and quoted text, as the server does", () => {
    const anonymous = (file: string): StackFrame[] => [
      { function: "", module: "https://cdn.vendor.test/phaser.js", file: "phaser.js", in_app: false },
      { function: "", module: `${PAGE}/${file}`, file, in_app: true },
    ]
    expect(ErrorKey.scriptMessage(anonymous("main.ts"), "Cannot read properties of undefined (reading 'takeDamage') at 12"))
      .toBe("main.ts Cannot read properties of undefined (reading 'takeDamage') at #")
    expect(ErrorKey.scriptMessage([], "Cannot read 'hp'")).toBe("Cannot read 'hp'")

    const filter = new ErrorFilter()
    expect(filter.admit("TypeError", "reading 'hp'", anonymous("main.ts"), 0)).not.toBeNull()
    expect(filter.admit("TypeError", "reading 'mp'", anonymous("main.ts"), 0), "another property").not.toBeNull()
    expect(filter.admit("TypeError", "reading 'hp'", anonymous("menu.ts"), 0), "another file").not.toBeNull()
    expect(filter.admit("TypeError", "reading 'hp'", anonymous("main.ts"), 0), "the same").toBeNull()
  })

  /* Scenario E4. */
  it("at most 50 distinct errors per session", () => {
    const filter = new ErrorFilter()
    let admitted = 0
    for (let i = 0; i < 60; i++) if (filter.admit("E", `m${"abcdefghij"[i % 10]}${"klmnopqrst"[Math.floor(i / 10)]}`, [], 0)) admitted++
    expect(admitted).toBe(ErrorFilter.maxPerSession)
  })

  /* Scenario E14. */
  it("an error that comes again is counted once a minute, as the session's total", async () => {
    const r = rig()
    const boom = () => r.client.reportError("TypeError", "boom", chromeStack("TypeError", "boom", `loop (${PAGE}/game.js:1:1)`))
    r.client.reportError("RangeError", "once", "")
    for (let frame = 0; frame < 200; frame++) boom()
    const last = r.clock.now()
    await sendNow(r.client)
    expect(repeats(r), "not before the minute").toEqual([])

    r.clock.advance(60_000)
    await sendNow(r.client)
    const error = r.transport.events().find((e) => (e.props as { type?: string }).type === "TypeError")!
    expect(repeats(r)).toEqual([[error.event_id, 199]])
    expect(Date.parse(r.transport.events().find((e) => e.name === "error_repeat")!.client_timestamp as string)).toBe(last)

    r.clock.advance(60_000)
    await sendNow(r.client)
    expect(repeats(r), "nothing came again").toHaveLength(1)

    boom()
    r.clock.advance(60_000)
    await sendNow(r.client)
    expect(repeats(r).at(-1)).toEqual([error.event_id, 200])
  })

  /* Scenario E15. */
  it("a known error is counted past the cap", () => {
    const filter = new ErrorFilter()
    const letters = "abcdefghij"
    const message = (i: number) => `m${letters[i % 10]}${letters[Math.floor(i / 10)]}`
    for (let i = 0; i < 60; i++) filter.admit("E", message(i), [], i)
    expect(filter.admit("E", message(0), [], 70)).toBeNull()
    expect(filter.admit("E", message(59), [], 71)).toBeNull()
    expect(filter.takeRepeats()).toEqual([{ eventId: "", repeats: 1, lastAt: 70 }])
  })

  /* Scenarios E16 and E17. */
  it("the count goes when the player leaves and before the session's end, without a number of its own", async () => {
    const r = rig()
    r.client.reportError("Error", "boom", "")
    r.client.reportError("Error", "boom", "")
    await r.client.onFocus(false)
    expect(repeats(r).map(([, count]) => count)).toEqual([1])

    r.client.reportError("Error", "boom", "")
    r.clock.advance(31 * 60_000)
    await r.client.onFocus(true)
    await sendNow(r.client)
    const names = r.transport.events().map((e) => e.name)
    expect(repeats(r).map(([, count]) => count)).toEqual([1, 2])
    expect(names[names.indexOf("session_end") - 1]).toBe("error_repeat")
    const first = r.transport.events().slice(0, names.indexOf("session_end") + 1).filter((e) => e.name !== "error_repeat")
    expect(first.map((e) => e.seq)).toEqual(first.map((_, i) => i))
  })

  /* Scenario E17. */
  it("the count puts no heartbeat off", async () => {
    const r = rig()
    r.client.reportError("Error", "boom", "")
    for (let second = 0; second < 95; second++) {
      r.clock.advance(1000)
      r.client.reportError("Error", "boom", "")
      await r.client.tick()
    }
    await sendNow(r.client)
    expect(repeats(r)).toHaveLength(1)
    expect(r.transport.events().filter((e) => e.name === "heartbeat")).toHaveLength(3)
  })

  /* Scenario E18. */
  it("a no drops the count with everything else", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    r.client.reportError("Error", "boom", "")
    r.client.reportError("Error", "boom", "")
    r.client.setConsent(false)
    r.clock.advance(60_000)
    await r.client.tick()
    await r.client.onFocus(false)
    expect(repeats(r)).toEqual([])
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

  /* Scenario E12. */
  it("a long message or stack line is cut before it is read, so it costs no more than a short one", async () => {
    const r = rig({ reportLevel: "logs" })
    /* No spaces: the address pattern tries each "/" as a start, so the time grows as the square of the length. */
    const long = "/".repeat(64 * 1024)
    const started = performance.now()
    r.client.reportLog("warn", long, "")
    r.client.reportError("Error", long, chromeStack("Error", long, `boot (${PAGE}/game.js:1:1)`))
    r.client.reportError("TypeError", "short", chromeStack("TypeError", "short", `step (${PAGE}/${long}/game.js:2:1)`))
    const spent = performance.now() - started

    expect(spent, "a 64 KB line took over a second before the cut").toBeLessThan(200)
    const events = await errorEvents(r)
    expect(events).toHaveLength(3)
    for (const event of events) {
      expect((event.props as { message: string }).message.length).toBeLessThanOrEqual(EventRules.maxValueLength)
      expect(((event.stack as string | undefined) ?? "").length).toBeLessThanOrEqual(EventRules.maxStackLength)
    }
    expect(events[1]!.frames, "the frame after a long header is still read").toHaveLength(1)
  })

  /* Scenario E7, E12. */
  it("a query the cut splits loses what is left of it, in the message and the stack", async () => {
    const r = rig({ reportLevel: "logs" })
    for (const [tag, before] of [["early", 10], ["inside", 977], ["after", 988]] as const) {
      /* The cut at 1024 characters falls inside the token, or just after the "?". Masked alike, so tagged. */
      const message = `${tag}${"w".repeat(before)} https://api.example.test/save?token=s3cret${"x".repeat(3000)}`
      r.client.reportLog("warn", message, "")
      r.client.reportError(`E${before}`, message, chromeStack(`E${before}`, message, `save (${PAGE}/game.js:1:2)`))
    }
    const events = await errorEvents(r)
    expect(events).toHaveLength(6)
    expect(JSON.stringify(events)).not.toMatch(/s3c|token=/)
  })

  /* Scenario E12. */
  it("a Firefox or Safari stack with long lines is cut too, and a frame cut short is text", async () => {
    const r = rig()
    const long = "/".repeat(64 * 1024)
    const started = performance.now()
    r.client.reportError("Error", long, [`boot@${PAGE}/game.js:1:1`, `${long}@${PAGE}/game.js:2:1`, `step@${PAGE}/${long}?t=s3cret:3:1`].join("\n"))
    expect(performance.now() - started).toBeLessThan(200)
    const [event] = await errorEvents(r)
    expect((event!.frames as StackFrame[]).map((f) => f.line), "the long lines are no frames").toEqual([1])
    expect(event!.stack as string).not.toContain("s3cret")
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
