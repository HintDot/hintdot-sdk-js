import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchTransport, retryAfterMs } from "../../src/browser/transport"

afterEach(() => vi.unstubAllGlobals())

describe("the fetch transport", () => {
  /* Scenario N9. */
  it("gives back the status, Retry-After and body, and status 0 instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 429, text: async () => "slow down", headers: { get: () => "120" } })))
    expect(await fetchTransport.post("https://x.test", "{}")).toEqual({ status: 429, retryAfterMs: 120_000, body: "slow down" })

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch")
    }))
    expect(await fetchTransport.post("https://x.test", "{}")).toEqual({ status: 0 })
  })

  /* Scenario P13: a screenshot goes as a JPEG with the key in a header, never with keepalive. */
  it("posts a screenshot as image/jpeg with the key in X-Api-Key", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ status: 503, text: async () => "", headers: { get: () => "60" } }))
    vi.stubGlobal("fetch", fetchMock)
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
    expect(await fetchTransport.postFile("https://x.test/v1/feedback/1/screenshot", "hd_key", "image/jpeg", null, jpeg))
      .toEqual({ status: 503, retryAfterMs: 60_000 })
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.headers).toEqual({ "Content-Type": "image/jpeg", "X-Api-Key": "hd_key" })
    expect(init.keepalive, "over keepalive's 64 KB: it waits for the next visit instead").toBeUndefined()
    expect([...new Uint8Array(await (init.body as Blob).arrayBuffer())]).toEqual([...jpeg])

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch")
    }))
    expect(await fetchTransport.postFile("https://x.test", "hd_key", "image/jpeg", null, jpeg)).toEqual({ status: 0 })
  })

  /* Scenario P18: why the server refused a file reaches the SDK, for its warning. */
  it("hands over the server's answer to a refused file", async () => {
    const body = `{"message":"This file is at most 10 MB."}`
    vi.stubGlobal("fetch", vi.fn(async () => ({ status: 413, text: async () => body, headers: { get: () => null } })))
    expect(await fetchTransport.postFile("https://x.test", "hd_key", "image/jpeg", null, new Uint8Array(1))).toEqual({ status: 413, body })
  })

  /* Scenario P27: a save goes as gzip with its name and time in headers, never with keepalive. */
  it("posts a save as application/gzip with its name and time", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ status: 201, text: async () => "", headers: { get: () => null } }))
    vi.stubGlobal("fetch", fetchMock)
    const gzip = Uint8Array.from([0x1f, 0x8b, 8, 0])
    expect(await fetchTransport.postFile("https://x.test/v1/feedback/1/save", "hd_key", "application/gzip",
      { "X-File-Name": "save.json", "X-Saved-At": "2026-12-23T14:02:00.000Z" }, gzip)).toEqual({ status: 201 })
    const init = fetchMock.mock.calls[0]![1] as RequestInit
    expect(init.headers).toEqual({ "X-File-Name": "save.json", "X-Saved-At": "2026-12-23T14:02:00.000Z",
      "Content-Type": "application/gzip", "X-Api-Key": "hd_key" })
    expect(init.keepalive).toBeUndefined()
  })

  it("reads Retry-After as seconds or a date", () => {
    expect(retryAfterMs("30")).toBe(30_000)
    expect(retryAfterMs("Wed, 09 Dec 2026 12:01:00 GMT", Date.UTC(2026, 11, 9, 12, 0, 0))).toBe(60_000)
    expect(retryAfterMs("soon")).toBeUndefined()
    expect(retryAfterMs(null)).toBeUndefined()
  })

  /* Scenario T8: a browser without a beacon is not one that refused it. */
  it("says whether the browser has a beacon", () => {
    vi.stubGlobal("navigator", {})
    expect(fetchTransport.canBeacon!()).toBe(false)
    vi.stubGlobal("navigator", { sendBeacon: () => true })
    expect(fetchTransport.canBeacon!()).toBe(true)
  })

  /* Scenario T8: beacons share the 64 KB with the keepalive requests in flight. */
  it("leaves a beacon the room the keepalive requests in flight do not take", async () => {
    let answer: () => void = () => {}
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => {
      answer = () => resolve({ status: 202, text: async () => "", headers: { get: () => null } })
    })))
    const room = fetchTransport.beaconRoom!()
    const sending = fetchTransport.post("https://x.test", "x".repeat(10_000))
    expect(fetchTransport.beaconRoom!()).toBe(room - 10_000)
    answer()
    await sending
    expect(fetchTransport.beaconRoom!()).toBe(room)
  })

  /* The browser's 64 KB for requests that outlive the page is shared: a larger body goes without keepalive. */
  it("sends a body past the keepalive budget without keepalive", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({ status: 202, text: async () => "", headers: { get: () => null } }))
    vi.stubGlobal("fetch", fetchMock)
    await fetchTransport.post("https://x.test", "x".repeat(1000))
    await fetchTransport.post("https://x.test", "x".repeat(70 * 1024))
    expect(fetchMock.mock.calls.map(([, init]) => init.keepalive)).toEqual([true, false])
  })
})
