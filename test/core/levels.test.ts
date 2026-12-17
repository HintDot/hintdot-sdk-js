import { describe, expect, it } from "vitest"
import { MAX_COUNTED_LEVELS } from "../../src/core/client"
import type { HttpResult } from "../../src/core/host"
import { rig, sendNow, type Rig } from "./fakes"

function levelProps(events: Record<string, unknown>[]) {
  return events.filter((e) => String(e.name).startsWith("level_"))
    .map((e) => [e.name, (e.props as Record<string, unknown>).attempt, (e.props as Record<string, unknown>).passes])
}

/* The server's answer to an accepted batch, naming the app's data epoch when given (any JSON value). */
function answer(epoch?: unknown): HttpResult {
  const named = epoch === undefined ? "" : `,"data_epoch":${JSON.stringify(epoch)}`
  return { status: 202, body: `{"success":true,"data":{"accepted":1,"rejected":0,"refused":[]${named}}}` }
}

/* Sends what is queued, the server answering it with `epoch`. */
async function sendAnswered(r: Rig, epoch?: unknown): Promise<void> {
  r.client.track("ping")
  r.transport.answers.push(answer(epoch))
  await sendNow(r.client)
}

function lastStart(r: Rig): Record<string, unknown> {
  return r.transport.events().filter((e) => e.name === "level_start").at(-1)!
}

function counts(e: Record<string, unknown>): string {
  const props = e.props as Record<string, unknown>
  return `${String(props.attempt)}/${String(props.passes)}`
}

const EPOCH = 1765000000000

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
  it("the counts survive a reload, start at the yes in full mode and go with a no", async () => {
    const r = rig({ mode: "full" })
    r.client.track("level_start", { level: 1 })
    r.client.setConsent(true)
    r.client.track("level_start", { level: 1 })
    r.client.quit()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const next = r.reopen()
    next.track("level_start", { level: 1 })
    await sendNow(next)
    expect(levelProps(r.transport.events()).map((l) => l[1]), "the start before the answer was dropped, not counted").toEqual([1, 2])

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

  /* Scenario L6. */
  it("counted level events carry the data epoch the server named, kept across a reload", async () => {
    const r = rig()
    r.client.track("level_start", { level: 1 })
    await sendAnswered(r, EPOCH)
    r.client.track("level_complete", { level: 1 })
    r.client.track("level_start", {})
    const full: Record<string, unknown> = { level: 1 }
    for (let i = 0; i < 29; i++) full[`p${i}`] = i
    r.client.track("level_start", full)
    r.client.track("shop_buy")
    await sendNow(r.client)

    const sent = r.transport.events().filter((e) => e.name !== "ping" && e.name !== "session_start")
    expect(sent.map((e) => [e.name, e.data_epoch])).toEqual([
      ["level_start", undefined], ["level_complete", EPOCH], ["level_start", undefined], ["level_start", undefined],
      ["shop_buy", undefined]])

    r.client.quit()
    const next = r.reopen()
    next.track("level_start", { level: 1 })
    await sendNow(next)
    expect(lastStart(r).data_epoch).toBe(EPOCH)
  })

  /* Scenario L7. */
  it("another data epoch clears the counts, the first one, the same one or none keeps them", async () => {
    const r = rig()
    r.client.track("level_start", { level: 1 })
    r.client.track("level_complete", { level: 1 })
    await sendAnswered(r, EPOCH)
    await sendAnswered(r, EPOCH)
    await sendAnswered(r)
    for (const unreadable of ["1766000000000", 1.5, null, {}]) await sendAnswered(r, unreadable)
    r.client.track("level_start", { level: 1 })
    await sendNow(r.client)
    expect(counts(lastStart(r)), "the first epoch learned keeps the counts").toBe("2/1")

    await sendAnswered(r, EPOCH + 1)
    r.client.track("level_start", { level: 1 })
    await sendNow(r.client)
    expect(counts(lastStart(r)), "the app's data was deleted: counted as a new install").toBe("1/0")
    expect(lastStart(r).data_epoch).toBe(EPOCH + 1)
  })

  /* Scenario L7: a tab that heard of the deletion clears the other tab's counts too. */
  it("another tab's new data epoch wins over this tab's counts", async () => {
    const r = rig()
    r.client.track("level_start", { level: 1 })
    r.client.track("level_complete", { level: 1 })
    await sendAnswered(r, EPOCH)
    const other = r.reopen({}, "tab-b")
    r.transport.answers.push(answer(EPOCH + 1))
    other.track("ping")
    await sendNow(other)
    r.client.syncState()
    r.client.track("level_start", { level: 1 })
    await sendNow(r.client)

    expect(counts(lastStart(r))).toBe("1/0")
    expect(lastStart(r).data_epoch).toBe(EPOCH + 1)
  })
})
