import { describe, expect, it } from "vitest"
import { rig, sendNow } from "./fakes"

describe("consent", () => {
  /* Scenario C1. */
  it("full mode collects nothing before the yes, and the yes starts the session under the new id", async () => {
    const r = rig({ mode: "full" })
    r.client.track("menu_opened")
    await sendNow(r.client)

    expect(r.transport.requests, "nothing sent before the answer").toEqual([])
    expect([...r.store.values.keys()], "nothing stored, not even the state").toEqual([])
    expect(r.client.status().queued).toBe(0)

    const yes = r.clock.time
    r.client.setConsent(true)
    r.client.track("level_start", { level: "1" })
    await sendNow(r.client)

    const events = r.transport.events()
    expect(events.map((e) => e.name), "nothing from before the answer").toEqual(["session_start", "first_launch", "level_start"])
    expect(events[0]!.client_timestamp, "the session starts at the yes").toBe(new Date(yes).toISOString())
    const installId = events[0]!.install_id
    expect(typeof installId).toBe("string")
    expect(events.every((e) => e.install_id === installId && e.session_id === events[0]!.session_id)).toBe(true)
    expect(events.every((e) => e.session_num === 1 && e.anon_id === undefined)).toBe(true)

    const next = r.reopen()
    next.track("again")
    await sendNow(next)
    expect(r.transport.events().at(-1)!.install_id, "the next load keeps the id").toBe(installId)
  })

  /* Scenario C2. */
  it("anonymous mode collects at once, without an install id or a session count", async () => {
    const r = rig({ mode: "anonymous" })
    r.client.track("menu_opened")
    await sendNow(r.client)

    const events = r.transport.events()
    expect(events.map((e) => e.name)).toEqual(["session_start", "menu_opened"])
    expect(events.every((e) => e.install_id === undefined && e.session_num === undefined)).toBe(true)
    expect(typeof events[0]!.anon_id).toBe("string")
  })

  /* Scenario C3. */
  it("a withdrawal deletes the id, the queue and the open session without a session_end, also on later loads", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    r.client.track("played")
    r.client.setConsent(false)
    await sendNow(r.client)

    expect(r.transport.requests).toEqual([])
    expect(r.store.batches()).toEqual([])
    expect(r.client.consent).toBe("denied")

    const next = r.reopen()
    next.track("played_again")
    await sendNow(next)
    expect(r.transport.requests, "a later load collects nothing").toEqual([])
  })

  /* Scenario C3. */
  it("a no before any yes sends nothing", async () => {
    const r = rig({ mode: "full" })
    r.client.track("menu_opened")
    r.client.setConsent(false)
    await sendNow(r.client)

    expect(r.transport.requests).toEqual([])
    expect(r.client.status().queued).toBe(0)
  })

  /* Scenario C4. */
  it("a yes after a no is a new install with a new session and a new first_launch", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendNow(r.client)
    const first = r.transport.events()[0]!.install_id
    r.client.setConsent(false)
    r.client.setConsent(true)
    await sendNow(r.client)

    const later = r.transport.events().slice(2)
    expect(later.map((e) => e.name)).toEqual(["session_start", "first_launch"])
    expect(later[0]!.install_id).not.toBe(first)
    expect(later[0]!.session_num).toBe(1)
  })

  /* Scenario C5. */
  it("a yes in anonymous mode keeps the open session", async () => {
    const r = rig({ mode: "anonymous" })
    r.client.track("a")
    r.client.setConsent(true)
    r.client.track("b")
    await sendNow(r.client)

    const sessions = new Set(r.transport.events().map((e) => e.session_id))
    expect(sessions.size).toBe(1)
    expect(r.transport.names()).toEqual(["session_start", "a", "b"])
  })

  /* Scenario C6. */
  it("an opt-out deletes everything and stays on later loads, opting back in starts as a first load", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    r.client.track("played")
    r.client.setOptOut(true)
    r.client.setConsent(true)
    await sendNow(r.client)

    expect(r.transport.requests).toEqual([])
    expect(r.client.consent, "the answer went with the opt-out").toBe("unknown")

    const next = r.reopen()
    expect(next.optedOut).toBe(true)
    next.setOptOut(false)
    next.track("back")
    await sendNow(next)
    expect(r.transport.requests, "full mode waits for an answer again").toEqual([])
    expect(next.status().queued).toBe(0)

    const third = r.reopen()
    expect(third.optedOut, "the opt-in is kept").toBe(false)
  })

  /* Scenario C7. */
  it("an anonymous id lasts the UTC week and the next load keeps it, a clock set back keeps it too", async () => {
    const r = rig({ mode: "anonymous" })
    r.client.track("a")
    await sendNow(r.client)
    const first = r.transport.events()[0]!.anon_id

    const next = r.reopen()
    next.track("b")
    await sendNow(next)
    expect(r.transport.events().at(-1)!.anon_id).toBe(first)

    r.clock.time = Date.UTC(2026, 11, 14, 0, 0, 1) /* the next Monday */
    next.track("c")
    await sendNow(next)
    const monday = r.transport.events().at(-1)!.anon_id
    expect(monday).not.toBe(first)

    r.clock.time = Date.UTC(2026, 11, 13, 23, 0, 0)
    next.track("d")
    await sendNow(next)
    expect(r.transport.events().at(-1)!.anon_id, "never back to an older week").toBe(monday)
  })

  /* Scenario C8. */
  it("an opt-out deletes the anonymous id", async () => {
    const r = rig({ mode: "anonymous" })
    r.client.track("a")
    await sendNow(r.client)
    const first = r.transport.events()[0]!.anon_id
    r.client.setOptOut(true)
    r.client.setOptOut(false)
    r.client.track("b")
    await sendNow(r.client)

    expect(r.transport.events().at(-1)!.anon_id).not.toBe(first)
  })

  /* Scenario C9. */
  it("a page closed before the answer leaves nothing, and the next load waits again", async () => {
    const r = rig({ mode: "full" })
    r.client.track("menu_opened")
    r.client.quit()

    expect([...r.store.values.keys()]).toEqual([])
    const next = r.reopen()
    expect(next.consent).toBe("unknown")
    await sendNow(next)
    expect(r.transport.requests).toEqual([])
  })
})
