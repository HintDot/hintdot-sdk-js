import { describe, expect, it } from "vitest"
import type { HintDotClient } from "../../src/core/client"
import { rig, sendNow, type Rig } from "./fakes"

const MINUTE = 60_000

/* The start_ properties of the last session_end sent. */
async function lastStart(r: Rig, client: HintDotClient = r.client): Promise<Record<string, unknown>> {
  await sendNow(client)
  const end = r.transport.events().filter((e) => e.name === "session_end").at(-1)!
  return Object.fromEntries(Object.entries(end.props as Record<string, unknown>).filter(([key]) => key.startsWith("start_")))
}

/* What the browser's storage holds, as one text. */
function stored(r: Rig): string {
  return r.store.keys("").map((key) => r.store.get(key)).join("\n")
}

describe("the game's start", () => {
  /* Scenarios B2 and B3. */
  it("the first gameReady is timed, later ones are ignored", async () => {
    const r = rig()
    r.client.gameReady(4200.6)
    r.client.gameReady(90_000)
    r.client.quit()
    expect(await lastStart(r)).toEqual({ start_stage: 3, start_ready_ms: 4201 })
    expect(r.log.warnings).toEqual([])
  })

  /* Scenario B4. */
  it("a page left while loading says it began and no time", async () => {
    const r = rig()
    r.client.quit()
    expect(await lastStart(r)).toEqual({ start_stage: 1 })
  })

  /* Scenarios B5 and B6. */
  it("a session a closed tab left sends its own start, saved at once", async () => {
    const r = rig()
    r.client.gameReady(4200)
    const next = r.reopen()
    next.recover(new Set())
    expect(await lastStart(r, next)).toEqual({ start_stage: 3, start_ready_ms: 4200 })
    next.quit()
    expect(await lastStart(r, next)).toEqual({ start_stage: 1 })
  })

  /* Scenario B7. */
  it("a later session of the page carries no start", async () => {
    const r = rig()
    await r.client.onPause(true)
    r.clock.advance(31 * MINUTE)
    await r.client.onPause(false)
    expect(await lastStart(r)).toEqual({ start_stage: 1 })
    r.client.gameReady(2_000_000)
    r.client.quit()
    expect(await lastStart(r)).toEqual({})
  })

  /* Scenario B10, and B11 for a browser without the clock. */
  it.each([0, -5, 600_001, Number.NaN, null])("a time of %s is not sent, the stage is", async (age) => {
    const r = rig()
    r.client.gameReady(age)
    r.client.quit()
    expect(await lastStart(r)).toEqual({ start_stage: 3 })
  })

  /* Scenario B12. */
  it("the page of the yes sends no start, the next one does", async () => {
    const r = rig({ mode: "full" })
    r.client.gameReady(1000)
    r.client.setConsent(true)
    r.client.gameReady(5000)
    r.client.quit()
    expect(await lastStart(r)).toEqual({})

    const next = r.reopen()
    next.gameReady(700)
    next.quit()
    expect(await lastStart(r, next)).toEqual({ start_stage: 3, start_ready_ms: 700 })
  })

  /* Scenario B13. */
  it("an opt-out deletes the start, and opting back in brings none", async () => {
    const r = rig()
    r.client.gameReady(1000)
    expect(stored(r)).toContain("readyMs")
    r.client.setOptOut(true)
    expect(stored(r)).not.toContain("readyMs")
    r.client.setOptOut(false)
    r.client.gameReady(5000)
    r.client.quit()
    expect(await lastStart(r)).toEqual({})
  })

  /* Scenario B14. */
  it("collectStartup false sends no start", async () => {
    const r = rig({ collectStartup: false })
    r.client.gameReady(1000)
    expect(stored(r)).not.toContain("readyMs")
    r.client.quit()
    expect(await lastStart(r)).toEqual({})
  })

  /* Scenario B16. */
  it("gameReady before start or after quit does nothing", async () => {
    const r = rig({}, { start: false })
    r.client.gameReady(1)
    r.client.start()
    r.client.quit()
    r.client.gameReady(2)
    expect(await lastStart(r)).toEqual({ start_stage: 1 })
  })

  /* Scenario B17: a session of an older SDK, and damaged ones. */
  it.each([undefined, 7, { stage: 2 }, { stage: "3" }])("a left session with the start %j is recovered without it", async (start) => {
    const r = rig()
    const key = r.store.keys("").find((k) => k.includes("session."))!
    r.store.set(key, JSON.stringify({ ...JSON.parse(r.store.get(key)!) as object, start }))
    const next = r.reopen()
    next.recover(new Set())
    expect(await lastStart(r, next)).toEqual({})
  })
})
