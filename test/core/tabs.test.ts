import { describe, expect, it } from "vitest"
import type { SendLock } from "../../src/core/dispatcher"
import { SESSION_TIMEOUT_MS } from "../../src/core/session"
import { rig, sendNow } from "./fakes"

describe("tabs of one game", () => {
  /* Scenario T1. */
  it("two tabs play their own sessions, and a tab still open is never recovered", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const other = r.reopen({}, "tab-b")
    other.recover(new Set(["tab-b", r.host.tabId]))
    await sendNow(other)

    const starts = r.transport.events().filter((e) => e.name === "session_start")
    expect(new Set(starts.map((e) => e.session_id)).size).toBe(2)
    expect(r.transport.names()).not.toContain("session_end")
  })

  /* Scenario T2. */
  it("a session a closed tab left is ended as recovered at its last activity", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const savedAt = r.clock.time
    r.clock.advance(60_000)
    const next = r.reopen({}, "tab-b")
    next.recover(new Set(["tab-b"]))
    await sendNow(next)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ reason: "recovered", cause: "unknown", duration_ms: 20_000 })
    expect(Date.parse(end.client_timestamp as string)).toBe(savedAt)
    next.recover(new Set(["tab-b"]))
    await sendNow(next)
    expect(r.transport.names().filter((n) => n === "session_end"), "recovered once").toHaveLength(1)
  })

  /* Scenario T3. */
  it("without Web Locks a left session is recovered only once it has been quiet for the session timeout", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const next = r.reopen({}, "tab-b")
    next.recover(null)
    await sendNow(next)
    expect(r.transport.names()).not.toContain("session_end")

    r.clock.advance(SESSION_TIMEOUT_MS)
    const third = r.reopen({}, "tab-c")
    third.recover(null)
    await sendNow(third)
    expect(r.transport.events().filter((e) => e.name === "session_end").map((e) => (e.props as { reason: string }).reason))
      .toContain("recovered")
  })

  /* Scenario T4. */
  it("a no in one tab stops the other at once", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    const other = r.reopen({}, "tab-b")
    other.setConsent(false)
    r.client.syncState()
    r.client.track("after_no")
    await sendNow(r.client)

    expect(r.transport.requests).toEqual([])
    expect(r.client.consent).toBe("denied")
  })

  /* Scenario T5. */
  it("a yes in one tab sends what the other held, under the same install id", async () => {
    const r = rig({ mode: "full" })
    r.client.track("held_here")
    const other = r.reopen({}, "tab-b")
    other.setConsent(true)
    r.client.syncState()
    await sendNow(r.client)
    await sendNow(other)

    const events = r.transport.events()
    const installIds = new Set(events.map((e) => e.install_id))
    expect(installIds.size).toBe(1)
    expect(events.map((e) => e.name)).toContain("held_here")
    expect(events.filter((e) => e.name === "first_launch"), "one first_launch for the install").toHaveLength(1)
  })

  /* Scenario T6. */
  it("one tab sends at a time: a tab that finds the lock taken skips its attempt", async () => {
    let taken = false
    const lock: SendLock = async (send) => {
      if (taken) return false
      taken = true
      try {
        await send()
      } finally {
        taken = false
      }
      return true
    }
    const r = rig({}, { lock })
    r.transport.hold = true
    const sending = sendNow(r.client)
    const other = r.reopen({}, "tab-b")
    await sendNow(other)
    expect(r.transport.requests, "the other tab skipped its attempt").toHaveLength(1)
    r.transport.release()
    await sending
    r.transport.hold = false
    await sendNow(other)
    expect(r.transport.requests).toHaveLength(2)
  })
})
