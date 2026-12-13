import { describe as group, expect, it } from "vitest"
import { describe } from "../../src/browser/errorHooks"

group("a thrown value as an error", () => {
  /* Scenario E13. */
  it("an object that is no Error is told by its message, its own text or its JSON, not as [object Object]", () => {
    class SaveError {
      message = "disk full"
      stack = "SaveError: disk full\n    at save (https://game.example.test/save.js:4:2)"
    }
    class Code {
      toString() {
        return "code 7"
      }
    }
    const rejected = (value: unknown) => describe(value, "UnhandledRejection", "no reason")

    expect(rejected({ code: 1 })).toEqual({ type: "UnhandledRejection", message: '{"code":1}', stack: "" })
    expect(rejected({ message: "timeout" })).toEqual({ type: "UnhandledRejection", message: "timeout", stack: "" })
    expect(rejected(new SaveError())).toEqual({ type: "SaveError", message: "disk full", stack: new SaveError().stack })
    expect(rejected(new Code())).toEqual({ type: "Code", message: "code 7", stack: "" })
    expect(rejected(Object.create(null))).toEqual({ type: "UnhandledRejection", message: "{}", stack: "" })
    expect(rejected(42).message).toBe("42")
    expect(rejected("save failed").message).toBe("save failed")
    expect(rejected(undefined).message).toBe("no reason")
  })

  /* Scenario E13. */
  it("an object that cannot be written as JSON still gives text", () => {
    const loop: Record<string, unknown> = { id: 3 }
    loop.self = loop
    expect(describe(loop, "UnhandledRejection").message).toBe("[object Object]")
  })
})
