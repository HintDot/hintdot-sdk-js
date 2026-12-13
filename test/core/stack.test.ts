import { describe, expect, it } from "vitest"
import { frameAt, noQuery, onlyExtensions, parseStack } from "../../src/core/stack"
import chromium from "./stacks/chromium.json"
import webkit from "./stacks/webkit.json"

/* The cases of HintDot's web tracker, whose reading of a stack this is a copy of. */

const SITE = "https://game.example.test"
const PAGE = `${SITE}/play/index.html`
const API = "https://api.example.com"

function chromeStack(type: string, message: string, ...frames: string[]) {
  return [`${type}: ${message}`, ...frames.map((frame) => `    at ${frame}`)].join("\n")
}

describe("reading a stack", () => {
  /* Scenario E1. */
  it("reads a V8 stack, the site's own code in-app, another site's and an extension's not", () => {
    const parsed = parseStack(chromeStack("TypeError", "boom", `r (${SITE}/assets/game-B3kx9.js?v=7:1:4821)`,
      "https://cdn.vendor.example/widget.js:2:88", "Object.run (chrome-extension://abcdef/content.js:9:3)"), "TypeError", "boom", PAGE)
    expect(parsed.text).toContain(`at r (${SITE}/assets/game-B3kx9.js:1:4821)`)
    expect(parsed.text).not.toContain("v=7")
    expect(parsed.frames).toEqual([
      { function: "r", module: `${SITE}/assets/game-B3kx9.js`, file: "game-B3kx9.js", line: 1, column: 4821, in_app: true },
      { function: "", module: "https://cdn.vendor.example/widget.js", file: "widget.js", line: 2, column: 88, in_app: false },
      { function: "Object.run", module: "chrome-extension://abcdef/content.js", file: "content.js", line: 9, column: 3, in_app: false },
    ])
  })

  /*
   * Scenario E1. V8 names an anonymous function by the object it was called on ("HTMLButtonElement.<anonymous>"):
   * the same name for every click handler, which would group unrelated errors as one.
   */
  it("leaves an anonymous V8 function's name empty, whatever object it was called on", () => {
    const parsed = parseStack(chromeStack("TypeError", "boom", `HTMLButtonElement.<anonymous> (${SITE}/main.js:36:13)`,
      `<anonymous> (${SITE}/main.js:40:2)`, `async Promise.all (index 0)`, `new <anonymous> (${SITE}/main.js:50:1)`,
      `Game.update (${SITE}/main.js:60:5)`), "TypeError", "boom", PAGE)
    expect(parsed.frames.map((f) => f.function)).toEqual(["", "", "", "Game.update"])
  })

  /* Scenario E1. */
  it("reads a Firefox or Safari stack", () => {
    const parsed = parseStack(`render@${SITE}/index.js:40:1177\n@${SITE}/index.js:1:9`, "TypeError", "e is undefined", PAGE)
    expect(parsed.frames.map((f) => [f.function, f.line, f.in_app])).toEqual([["render", 40, true], ["", 1, true]])
  })

  /* A game on itch.io runs on a subdomain of itch.zone: a script on the parent or a sibling host is not the game's. */
  it("counts a script on the page's host, a subdomain or the parent as the game's", () => {
    const page = "https://html-classic.itch.zone/html/123/index.html"
    const parsed = parseStack(chromeStack("Error", "x", "a (https://html-classic.itch.zone/html/123/game.js:1:1)",
      "b (https://static.itch.io/api.js:1:1)"), "Error", "x", page)
    expect(parsed.frames.map((f) => f.in_app)).toEqual([true, false])
  })

  it("drops a query with no address before it, as location.search gives it", () => {
    const message = "Login failed for ?code=s3cret, then \"?state=s3cret\" and #access_token=s3cret"
    expect(noQuery(message)).toBe("Login failed for , then \"\" and ")
  })

  it("keeps a question mark or hash that is no address's", () => {
    expect(noQuery("Unexpected token '?'")).toBe("Unexpected token '?'")
    expect(noQuery("Did you mean 'map'? Error #42 or ok?")).toBe("Did you mean 'map'? Error #42 or ok?")
  })

  it("cleans an address in a message: text loses the whole query", () => {
    const messages: [string, string][] = [
      [`A ${API}/u?at=12:34:56&t=s3cret`, `A ${API}/u`],
      ["B /api/u?at=12:34:56", "B /api/u"],
      ["C api/профиль?t=s3cret#x", "C api/профиль"],
      ["D profile.php?t=(s3cret)", "D profile.php)"],
      [`E bob@mail.example ${API}/u?at=12:34:56`, `E bob@mail.example ${API}/u`],
      [`F bob@${API}/u?at=12:34:56`, `F bob@${API}/u`],
      ["G './a?raw' and '?' or ok? #42", "G './a' and '?' or ok? #42"],
    ]
    for (const [message, clean] of messages) expect(noQuery(message)).toBe(clean)
  })

  it("a V8 stack whose header is the message keeps its frames' line and column", () => {
    const message = `Failed bob@${API}/u?at=12:34:56\nsecond ${API}/v?t=s3cret:1:2`
    const stack = [`Error: ${message}`, `    at r (${SITE}/app.js?at=12:34:56:1:2)`,
      `    at ${SITE}/app.js?t=(s3cret)x:3:4`, `    note bob@mail.example ${API}/w?at=12:34:56`].join("\n")
    const parsed = parseStack(stack, "Error", message, PAGE)
    expect(parsed.text).toBe([`Error: Failed bob@${API}/u`, `second ${API}/v`, `    at r (${SITE}/app.js:1:2)`,
      `    at ${SITE}/app.js:3:4`, `    note bob@mail.example ${API}/w`].join("\n"))
    expect(parsed.frames.map((f) => [f.file, f.line, f.column])).toEqual([["app.js", 1, 2], ["app.js", 3, 4]])
  })

  it("a V8 stack whose header no longer matches the message", () => {
    const parsed = parseStack([`Error: original bob@${API}/u?at=12:34:56`, `    at r (${SITE}/app.js:1:2)`].join("\n"),
      "Error", "changed", PAGE)
    expect(parsed.text).toBe([`Error: original bob@${API}/u`, `    at r (${SITE}/app.js:1:2)`].join("\n"))
  })

  it("a Firefox or Safari stack with a line that is no frame", () => {
    const parsed = parseStack([`render@${SITE}/index.js?at=12:34:56:40:1177`, `note bob@mail.example ${API}/w?at=12:34:56`,
      "note bob@x/u?at=12:34:56", `@${SITE}/index.js:1:9`].join("\n"), "TypeError", "e is undefined", PAGE)
    expect(parsed.text).toBe([`render@${SITE}/index.js:40:1177`, `note bob@mail.example ${API}/w`, "note bob@x/u",
      `@${SITE}/index.js:1:9`].join("\n"))
    expect(parsed.frames.map((f) => [f.function, f.line])).toEqual([["render", 40], ["", 1]])
  })

  it("resolves a relative frame against the page", () => {
    const parsed = parseStack(chromeStack("Error", "boom", "r (/assets/app.js?v=7:1:2)", "./chunk.js:3:4",
      "w (//cdn.other.test/widget.js?t=s3cret:5:6)"), "Error", "boom", PAGE)
    expect(parsed.frames.map((f) => [f.module, f.in_app])).toEqual([
      [`${SITE}/assets/app.js`, true], [`${SITE}/play/chunk.js`, true], ["https://cdn.other.test/widget.js", false]])
  })

  it("a frame from an error event without a stack, and extensions only", () => {
    const frame = frameAt(`${SITE}/game.js?x=1`, 3, 4, PAGE)
    expect(frame).toEqual({ function: "", module: `${SITE}/game.js`, file: "game.js", line: 3, column: 4, in_app: true })
    expect(onlyExtensions([frameAt("moz-extension://a/b.js", 1, 1, PAGE)])).toBe(true)
    expect(onlyExtensions([frame])).toBe(false)
  })
})

/*
 * Real stacks, captured by scripts/capture-stacks.mjs from test/core/stacks/game.js in Playwright's browsers: the
 * file as written and minified. Firefox does not start on the machine they were captured on, so it has none yet.
 */
describe("reading the stacks real browsers throw", () => {
  type Case = { type: string; message: string; stack: string }
  type Capture = { browser: string; page: string; cases: Record<string, Record<string, Case>> }
  const captures = [chromium, webkit] as Capture[]

  /* The function of the first frame, as each engine names it. Empty: an anonymous function. */
  const crashSite: Record<string, Record<string, string>> = {
    chromium: { method: "Player.jump", handler: "", callback: "", async: "loadLevel", constructor: "new Enemy", eval: "evalCase" },
    webkit: { method: "jump", handler: "", callback: "", async: "loadLevel", constructor: "Enemy", eval: "evalCase" },
  }
  /* The line of game.js the error is thrown on, or for eval the line that called it. */
  const lines: Record<string, number> = { method: 11, handler: 24, callback: 36, async: 45, constructor: 55, eval: 67 }

  for (const capture of captures) {
    const parsed = (file: string, name: string) => {
      const c = capture.cases[file]![name]!
      return parseStack(c.stack, c.type, c.message, capture.page)
    }

    /* Scenario E1. */
    it(`${capture.browser}: every frame is the game's script or its page, crash site first`, () => {
      for (const [name, fn] of Object.entries(crashSite[capture.browser]!)) {
        const frames = parsed("game.js", name).frames
        expect(frames[0], name).toMatchObject({ function: fn, file: "game.js", line: lines[name], in_app: true })
        expect(frames.every((f) => f.in_app && ["game.js", "index.html"].includes(f.file ?? "")), name).toBe(true)
        expect(frames.every((f) => (f.line ?? 0) > 0 && (f.column ?? 0) > 0), name).toBe(true)
      }
    })

    /* Scenario E1. Native frames ("forEach@[native code]", "at Array.forEach (<anonymous>)") and eval's own are no frames. */
    it(`${capture.browser}: native code and code made by eval give no frame, the text keeps them`, () => {
      const callback = parsed("game.js", "callback")
      expect(callback.frames.map((f) => f.function)).toEqual(["", "callback", ""])
      expect(callback.text).toContain("forEach")
      expect(parsed("game.js", "eval").frames.map((f) => f.function)[0]).toBe("evalCase")
    })

    /* Scenario E1. A minified game is one line: frames differ by column, and the names are the minifier's. */
    it(`${capture.browser}: a minified script is read as the same frames on line 1`, () => {
      for (const name of Object.keys(lines)) {
        const readable = parsed("game.js", name).frames
        const minified = parsed("game.min.js", name).frames
        expect(minified.map((f) => f.file === "index.html" ? f.file : `${f.file}:${f.line}`), name)
          .toEqual(readable.map((f) => f.file === "index.html" ? f.file : "game.min.js:1"))
        expect(minified.every((f) => f.in_app), name).toBe(true)
      }
      /* A method keeps its name, a function gets the minifier's. */
      expect(parsed("game.min.js", "method").frames.map((f) => f.function).slice(0, 2))
        .toEqual([crashSite[capture.browser]!.method!.replace("Player", "e"), "c"])
    })
  }
})
