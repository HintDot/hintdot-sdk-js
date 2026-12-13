// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { deviceProps } from "../../src/browser/device"

describe("the screen on session_start", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function screenOf(width: number, height: number, ratio: number): unknown {
    vi.stubGlobal("screen", { width, height })
    vi.stubGlobal("devicePixelRatio", ratio)
    return deviceProps().screen
  }

  /* Scenario S11: a fractional pixel ratio does not turn 1920x1080 into 1921x1081. */
  it("gives the physical size under a fractional pixel ratio, not one pixel off", () => {
    // Windows at 150% and a page zoom of 110%: the browser rounds 1920x1080 to 1164x655 CSS pixels.
    expect(screenOf(1164, 655, 1.65)).toBe("1920x1080")
    // Windows at 125%.
    expect(screenOf(1536, 864, 1.25)).toBe("1920x1080")
    // An Android phone at 2.625: 1080x2400 is 411x914 CSS pixels.
    expect(screenOf(411, 914, 2.625)).toBe("1080x2400")
    // 1366x768 at 150%: a size that is not a multiple of 8 stays as it is.
    expect(screenOf(911, 512, 1.5)).toBe("1366x768")
  })

  /* Scenario S11: a whole pixel ratio multiplies exactly, an odd size included. */
  it("multiplies exactly under a whole pixel ratio", () => {
    expect(screenOf(393, 852, 3)).toBe("1179x2556")
    expect(screenOf(1920, 1080, 1)).toBe("1920x1080")
  })
})
