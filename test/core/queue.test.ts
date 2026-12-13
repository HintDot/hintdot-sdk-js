import { describe, expect, it } from "vitest"
import { nullLog } from "../../src/core/host"
import { EventQueue } from "../../src/core/queue"
import { FakeClock, FakeStore, TestLog, rig, seeded, sendNow } from "./fakes"

function line(name: string, extra = ""): string {
  return JSON.stringify({ name, client_timestamp: "2026-12-09T12:00:00.000Z", pad: extra })
}

function queue(store = new FakeStore(), maxChars?: number, clock = new FakeClock(), log = new TestLog()) {
  return { store, clock, log, queue: new EventQueue(store, "hintdot.k.", clock, log, seeded(), maxChars) }
}

describe("the stored queue", () => {
  /* Scenario Q1. */
  it("writes nothing before the first event", async () => {
    const r = rig({ mode: "full" })
    await sendNow(r.client)
    expect([...r.store.values.keys()]).toEqual([])
  })

  /* Scenario Q2. */
  it("a stored batch holds at most one server batch, and a request at most that many events", async () => {
    const { store, queue: q } = queue()
    for (let i = 0; i < 250; i++) q.append(line("e"))
    q.persist()
    expect(store.batches().map((key) => store.get(key)!.split("\n").length)).toEqual([100, 100, 50])
    expect(q.oldest()!.lines).toHaveLength(100)
  })

  /* Scenario Q3. */
  it("events survive a reload and are read oldest first, also when written in one millisecond or after the clock stepped back", () => {
    const { store, clock, queue: q } = queue()
    q.append(line("first"))
    q.persist()
    q.append(line("second"))
    q.persist()
    clock.advance(-60_000)
    q.append(line("third"))
    q.persist()
    const reopened = new EventQueue(store, "hintdot.k.", clock, nullLog, seeded(9))
    expect(reopened.oldest()!.lines.map((l) => JSON.parse(l).name)).toEqual(["first", "second", "third"])
  })

  /* Scenario Q4. */
  it("an unreadable line is skipped", () => {
    const { store, log, queue: q } = queue()
    q.append(line("ok"))
    q.persist()
    const key = store.batches()[0]!
    store.values.set(key, `${store.get(key)}\n{"torn`)
    expect(q.oldest()!.lines).toHaveLength(1)
    expect(log.warnings.some((w) => w.includes("unreadable"))).toBe(true)
  })

  /* Scenario Q5. */
  it("over the cap the oldest batches lose their ordinary events but keep their session starts and ends", () => {
    const { store, queue: q } = queue(new FakeStore(), 2000)
    q.append(line("session_start"))
    q.append(line("old", "x".repeat(600)))
    q.persist()
    q.append(line("newer", "y".repeat(600)))
    q.persist()
    q.append(line("newest", "z".repeat(600)))
    q.persist()

    const names = store.queued().map((e) => e.name)
    expect(names).toEqual(["session_start", "newer", "newest"])
  })

  /* Scenario Q5. */
  it("a full browser storage makes room from the oldest batches, and what it still refuses waits in memory", () => {
    const store = new FakeStore()
    const { queue: q, log } = queue(store)
    q.append(line("old"))
    q.persist()
    let full = true
    store.failWrites = () => full
    q.append(line("session_end"))
    q.persist()
    expect(log.warnings.some((w) => w.includes("refused"))).toBe(true)
    expect(q.count()).toBe(2)

    full = false
    q.persist()
    expect(store.queued().map((e) => e.name)).toEqual(["old", "session_end"])
  })

  /* Scenario Q6. */
  it("batches older than the server accepts are dropped", () => {
    const { clock, queue: q } = queue()
    q.append(line("ancient"))
    q.persist()
    clock.advance(EventQueue.maxAgeMs + 1)
    expect(q.oldest()).toBeNull()
  })

  /* Scenario Q7. */
  it("each API key has its own storage", async () => {
    const a = rig({ apiKey: "hd_a" })
    await sendNow(a.client)
    const prefixes = new Set([...a.store.values.keys()].map((key) => key.split(".").slice(0, 2).join(".")))
    const b = rig({ apiKey: "hd_b" })
    await sendNow(b.client)
    const other = new Set([...b.store.values.keys()].map((key) => key.split(".").slice(0, 2).join(".")))
    expect([...prefixes]).not.toEqual([...other])
  })

  /* Scenario H1. */
  it("an unreadable stored state is reset with a warning", () => {
    const r = rig({ mode: "full" })
    r.store.values.set(r.client.stateKeys[0]!, "{not json")
    const again = r.reopen()
    expect(again.consent).toBe("unknown")
    expect(r.log.warnings.some((w) => w.includes("unreadable"))).toBe(true)
  })

  /* Scenario H2. */
  it("a storage that refuses every write never throws and says why", async () => {
    const r = rig({}, { start: false })
    r.store.failWrites = () => true
    expect(() => r.client.start()).not.toThrow()
    r.client.track("played")
    await sendNow(r.client)
    expect(r.log.warnings.some((w) => w.includes("storage"))).toBe(true)
  })
})
