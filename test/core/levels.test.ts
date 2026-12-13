import { describe, expect, it } from "vitest"
import { MAX_COUNTED_LEVELS } from "../../src/core/client"
import { rig, sendNow } from "./fakes"

function levelProps(events: Record<string, unknown>[]) {
  return events.filter((e) => String(e.name).startsWith("level_"))
    .map((e) => [e.name, (e.props as Record<string, unknown>).attempt, (e.props as Record<string, unknown>).passes])
}

describe("levels", () => {
  /* Scenario L1. */
  it("level events carry the attempt and the passes before it, replacing the game's own", async () => {
    const r = rig()
    r.client.track("level_start", { level: "1-1", attempt: 99 })
    r.client.track("level_fail", { level: "1-1" })
    r.client.track("level_start", { level: "1-1" })
    r.client.track("level_complete", { level: "1-1", passes: 99 })
    r.client.track("level_start", { level: "1-1" })
    await sendNow(r.client)

    expect(levelProps(r.transport.events())).toEqual([
      ["level_start", 1, 0], ["level_fail", 1, 0], ["level_start", 2, 0], ["level_complete", 2, 0], ["level_start", 3, 1]])
  })

  /* Scenario L2. */
  it("the counts survive a reload, wait for the yes in full mode and go with a no", async () => {
    const r = rig({ mode: "full" })
    r.client.track("level_start", { level: 1 })
    r.client.setConsent(true)
    r.client.quit()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const next = r.reopen()
    next.track("level_start", { level: 1 })
    await sendNow(next)
    expect(levelProps(r.transport.events()).map((l) => l[1])).toEqual([1, 2])

    next.setConsent(false)
    next.setConsent(true)
    next.track("level_start", { level: 1 })
    await sendNow(next)
    expect(levelProps(r.transport.events()).at(-1)![1], "a yes after a no starts at zero").toBe(1)
  })

  /* Scenario L3. */
  it("anonymous counts outlive the weekly id", async () => {
    const r = rig({ mode: "anonymous" })
    r.client.track("level_start", { level: "boss" })
    r.clock.time = Date.UTC(2026, 11, 21, 12, 0, 0)
    r.client.track("level_start", { level: "boss" })
    await sendNow(r.client)

    const starts = r.transport.events().filter((e) => e.name === "level_start")
    expect(starts[0]!.anon_id).not.toBe(starts[1]!.anon_id)
    expect(levelProps(starts).map((l) => l[1])).toEqual([1, 2])
  })

  /* Scenario L4. */
  it("a level event without level or room is sent without counts, levels past the cap with one warning", async () => {
    const r = rig()
    r.client.track("level_start", {})
    const full: Record<string, unknown> = { level: "x" }
    for (let i = 0; i < 29; i++) full[`p${i}`] = i
    r.client.track("level_start", full)
    for (let i = 0; i < MAX_COUNTED_LEVELS + 2; i++) r.client.track("level_start", { level: `l${i}` })
    await sendNow(r.client)
    for (let i = 0; i < 20; i++) await sendNow(r.client)

    const starts = r.transport.events().filter((e) => e.name === "level_start")
    expect((starts[0]!.props as Record<string, unknown>).attempt).toBeUndefined()
    expect((starts[1]!.props as Record<string, unknown>).attempt).toBeUndefined()
    expect((starts.at(-1)!.props as Record<string, unknown>).attempt).toBeUndefined()
    expect(r.log.warnings.filter((w) => w.includes("levels are counted"))).toHaveLength(1)
  })

  /* Scenario L5. */
  it("a complete raises passes only when it closes an open start, and a new session closes the start", async () => {
    const r = rig()
    r.client.track("level_complete", { level: 1 })
    r.client.track("level_start", { level: 1 })
    r.clock.advance(31 * 60_000)
    r.client.track("level_complete", { level: 1 })
    r.client.track("level_start", { level: 1 })
    await sendNow(r.client)

    expect(levelProps(r.transport.events())).toEqual([
      ["level_complete", 0, 0], ["level_start", 1, 0], ["level_complete", 1, 0], ["level_start", 2, 0]])
    expect(r.log.warnings.filter((w) => w.includes("no open 'level_start'"))).toHaveLength(2)
  })

  /* Scenario N13. */
  it("a level event is sent with the next tick, other events wait for the interval", async () => {
    const r = rig()
    await sendNow(r.client)
    r.client.track("ordinary")
    await r.client.tick()
    expect(r.transport.names()).not.toContain("ordinary")

    r.client.track("level_start", { level: 1 })
    await r.client.tick()
    expect(r.transport.names()).toContain("level_start")
  })
})
