// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { osVersionOf } from "../../src/browser/os-version"

describe("the OS version from client hints", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("names Windows by its platform version, as the User-Agent cannot", () => {
    expect(osVersionOf("Windows", "19.0.0")).toBe("Windows 11")
    expect(osVersionOf("Windows", "13.0.0")).toBe("Windows 11")
    expect(osVersionOf("Windows", "10.0.0")).toBe("Windows 10")
    expect(osVersionOf("Windows", "1.0.0")).toBe("Windows 10")
    expect(osVersionOf("Windows", "0.3.0")).toBe("Windows 8.1")
    expect(osVersionOf("Windows", "0.1.0")).toBe("Windows 7")
  })

  it("keeps the version of other systems without trailing zeros", () => {
    expect(osVersionOf("macOS", "15.3.0")).toBe("macOS 15.3")
    expect(osVersionOf("Android", "14.0.0")).toBe("Android 14")
    expect(osVersionOf("Chrome OS", "16181.61.0")).toBe("Chrome OS 16181.61")
  })

  it("says nothing without a version", () => {
    expect(osVersionOf("Linux", "")).toBe("")
    expect(osVersionOf("", "15.0.0")).toBe("")
    expect(osVersionOf("Windows", "x")).toBe("")
  })

  /* Scenario S10: the answer comes later, session_end carries it. */
  it("the device properties carry it once the browser has answered", async () => {
    let answer: (values: { platform: string; platformVersion: string }) => void = () => {}
    vi.stubGlobal("navigator", {
      ...navigator,
      language: "en-US",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      userAgentData: {
        mobile: false,
        getHighEntropyValues: () => new Promise((resolve) => { answer = resolve }),
      },
    })
    const { deviceProps } = await import("../../src/browser/device")

    expect(deviceProps(), "before the answer").not.toHaveProperty("os_version")
    answer({ platform: "Windows", platformVersion: "19.0.0" })
    await Promise.resolve()
    await Promise.resolve()
    expect(deviceProps()).toMatchObject({ os_version: "Windows 11" })
  })

  it("a browser without client hints sends no version", async () => {
    const { deviceProps } = await import("../../src/browser/device")
    await Promise.resolve()

    expect(deviceProps()).not.toHaveProperty("os_version")
  })
})
