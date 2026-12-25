import { describe, expect, it } from "vitest"
import { HEARTBEAT_INTERVAL_MS } from "../../src/core/client"
import { SessionTracker } from "../../src/core/session"
import { rig, sendNow } from "./fakes"

const MINUTE = 60_000

describe("sessions", () => {
  /* Scenario S1. */
  it("duration is the whole span, engaged time only the visible, focused part", async () => {
    const r = rig()
    r.clock.advance(MINUTE)
    await r.client.onPause(true)
    r.clock.advance(5 * MINUTE)
    await r.client.onPause(false)
    r.clock.advance(MINUTE)
    r.client.quit()

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ duration_ms: 7 * MINUTE, engaged_ms: 2 * MINUTE, reason: "quit" })
  })

  /* Scenario S10. */
  it("a device property known only after session_start goes on session_end", async () => {
    const r = rig({}, { start: false })
    let device: Record<string, unknown> = { cpu_cores: 8 }
    r.host.deviceProps = () => ({ ...device })
    r.client.start()
    device = { cpu_cores: 8, os_version: "Windows 11" }
    r.client.quit()
    await sendNow(r.client)

    const start = r.transport.events().find((e) => e.name === "session_start")!
    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(start.props).not.toHaveProperty("os_version")
    expect(end.props).toMatchObject({ os_version: "Windows 11", reason: "quit" })
    expect(end.props, "what session_start had is not repeated").not.toHaveProperty("cpu_cores")
  })

  /* Scenario S10. */
  it("session_end carries no device property when session_start had them all", async () => {
    const r = rig()
    r.client.quit()
    await sendNow(r.client)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(Object.keys(end.props as object).sort()).toEqual(["duration_ms", "engaged_ms", "reason", "start_stage"])
  })

  /* Scenario S2. */
  it("30 minutes hidden end the session, coming back starts a new one", async () => {
    const r = rig()
    await r.client.onPause(true)
    r.clock.advance(31 * MINUTE)
    await r.client.onPause(false)
    await sendNow(r.client)

    const names = r.transport.names()
    expect(names.filter((n) => n === "session_start")).toHaveLength(2)
    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ reason: "timeout" })
  })

  /* Scenario S3. */
  it("a computer asleep for an hour is not play time", async () => {
    const r = rig()
    r.clock.advance(MINUTE)
    await r.client.tick()
    r.clock.advance(60 * MINUTE)
    await r.client.tick()
    await sendNow(r.client)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ engaged_ms: MINUTE, reason: "timeout" })
  })

  /* Scenario S5. */
  it("a game event while unfocused marks the game active again", async () => {
    const r = rig()
    await r.client.onFocus(false)
    r.client.track("clicked")
    await sendNow(r.client)

    const beats = r.transport.events().filter((e) => e.name === "heartbeat")
    expect(beats.map((b) => (b.props as { focused: boolean }).focused)).toEqual([false, true])
  })

  /* Scenario S6, S8. */
  it("an active silent session sends a heartbeat with its engaged time, hiding the tab one at once, none offline", async () => {
    const r = rig()
    await sendNow(r.client)
    r.clock.advance(HEARTBEAT_INTERVAL_MS)
    await r.client.tick()
    const beat = r.transport.events().find((e) => e.name === "heartbeat")!
    expect(beat.props).toEqual({ focused: true, engaged_ms: HEARTBEAT_INTERVAL_MS })

    r.online.value = false
    r.clock.advance(HEARTBEAT_INTERVAL_MS)
    await r.client.tick()
    expect(r.client.status().queued, "no heartbeat queued offline").toBe(0)

    r.online.value = true
    await r.client.onPause(true)
    const last = r.transport.events().at(-1)!
    expect(last.name).toBe("heartbeat")
    expect((last.props as { focused: boolean }).focused).toBe(false)
  })

  /* Scenario S7. */
  it("the device clock going back neither ends the session nor counts negative time", async () => {
    const r = rig()
    r.clock.advance(MINUTE)
    await r.client.tick()
    r.clock.advance(-10 * MINUTE)
    await r.client.tick()
    r.clock.advance(MINUTE)
    r.client.quit()

    const ends = r.transport.events().filter((e) => e.name === "session_end")
    expect(ends).toHaveLength(1)
    expect((ends[0]!.props as { engaged_ms: number }).engaged_ms).toBeGreaterThanOrEqual(0)
  })

  /* Scenario S9. */
  it("engaged time keeps the fractions of a millisecond between frames", () => {
    const tracker = new SessionTracker()
    tracker.begin("s", 0)
    let now = 0
    for (let i = 0; i < 60; i++) {
      now += 1000 / 60
      tracker.advance(now)
    }
    expect(tracker.current!.engagedMs).toBe(1000)
  })

  /* Scenario U1, U2. */
  it("a new version or build is one app_update with the previous version and what changed", async () => {
    const r = rig({ appVersion: "1.0.0", build: "a" })
    r.client.quit()
    for (const [appVersion, build] of [["1.0.0", "a"], ["1.1.0", "a"], ["1.1.0", "b"], ["1.1.0", ""]] as const) {
      r.reopen({ appVersion, build }).quit()
      await Promise.resolve()
    }

    const updates = r.transport.events().filter((e) => e.name === "app_update")
    expect(updates.map((e) => e.props)).toEqual([
      { previous_version: "1.0.0", changed: "version" },
      { previous_version: "1.1.0", changed: "rebuild" },
    ])
  })

  /* Scenario A3. */
  it("quit ends the session once and later calls are ignored", async () => {
    const r = rig()
    r.client.quit()
    r.client.quit()
    r.client.track("after")
    await sendNow(r.client)
    await Promise.resolve()

    expect(r.transport.names()).toEqual(["session_start", "session_end"])
    expect(r.store.keys("hintdot.").some((key) => key.includes(".session.")), "no open session left to recover").toBe(false)
  })

  /* Scenario A3. */
  it("quit during a request lets it finish and starts no other", async () => {
    const r = rig()
    r.transport.hold = true
    const sending = sendNow(r.client)
    r.client.track("late")
    r.client.quit()
    r.transport.release()
    await sending

    expect(r.transport.requests).toHaveLength(1)
    expect(r.store.queued().map((e) => e.name), "the rest waits for the next load").toEqual(["late", "session_end"])
  })
})
