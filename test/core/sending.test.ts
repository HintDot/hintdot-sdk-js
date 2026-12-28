import { describe, expect, it } from "vitest"
import { DEBUG_SEND_INTERVAL_MS, SEND_INTERVAL_MS } from "../../src/core/client"
import { FIRST_BACKOFF_MS, MAX_BACKOFF_MS, backoff, decide, failure } from "../../src/core/sendPolicy"
import { rig, seeded, sendNow } from "./fakes"

describe("sending", () => {
  /* Scenario N1, N3. */
  it("each status has one answer, and a longer Retry-After wins", () => {
    const random = () => 0.5
    expect(decide({ status: 202 }, 1, random).action).toBe("delete")
    expect(decide({ status: 401 }, 1, random).action).toBe("stop")
    expect(decide({ status: 413 }, 1, random).action).toBe("split")
    for (const status of [0, 408, 429, 500, 503]) expect(decide({ status }, 1, random).action).toBe("retry")
    expect(decide({ status: 400 }, 1, random).action).toBe("drop")
    expect(decide({ status: 503, retryAfterMs: 120_000 }, 1, random).delayMs).toBe(120_000)
  })

  /* Scenario N2. */
  it("backoff doubles from 30 s to 15 minutes with jitter", () => {
    const random = seeded(3)
    const first = backoff(1, random)
    expect(first).toBeGreaterThanOrEqual(FIRST_BACKOFF_MS * 0.8)
    expect(first).toBeLessThanOrEqual(FIRST_BACKOFF_MS * 1.2)
    expect(backoff(2, () => 0.5)).toBe(2 * FIRST_BACKOFF_MS)
    expect(backoff(30, () => 0.99)).toBe(MAX_BACKOFF_MS)
  })

  /* Scenario N4, N14. */
  it("nothing is tried offline, and a flush asked then sends when the network is back", async () => {
    const r = rig()
    r.online.value = false
    await sendNow(r.client)
    expect(r.transport.requests).toEqual([])
    r.online.value = true
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(1)
  })

  /* Scenario N5. */
  it("401 stops sending and keeps the queue, a refusal for good drops the batch with a warning", async () => {
    const r = rig()
    r.transport.answers = [{ status: 400 }]
    await sendNow(r.client)
    expect(r.log.warnings.some((w) => w.includes("HTTP 400"))).toBe(true)
    expect(r.store.batches()).toEqual([])

    r.client.track("kept")
    r.transport.answers = [{ status: 401 }]
    await sendNow(r.client)
    await sendNow(r.client)
    expect(r.transport.requests).toHaveLength(2)
    expect(r.client.status().sending.stopped).toBe(true)
    expect(r.store.queued().map((e) => e.name)).toEqual(["kept"])
  })

  /* Scenario N6. */
  it("a batch too large is sent in halves", async () => {
    const r = rig()
    for (let i = 0; i < 9; i++) r.client.track("e")
    r.transport.answers = [{ status: 413 }]
    await sendNow(r.client)
    await r.client.tick()
    await r.client.tick()
    expect(r.transport.requests.map((q) => (q.body.events as unknown[]).length)).toEqual([10, 5, 5])
  })

  /* Scenario N6. */
  it("several stored batches too large together go fewer at a time", async () => {
    const r = rig()
    r.online.value = false
    await r.client.tick()
    r.clock.advance(1)
    r.client.track("a")
    await r.client.tick()
    r.clock.advance(1)
    r.client.track("b")
    await r.client.tick()
    expect(r.store.batches()).toHaveLength(3)
    r.online.value = true
    r.transport.answers = [{ status: 413 }]
    await sendNow(r.client)
    for (let i = 0; i < 3; i++) await r.client.tick()
    const sizes = r.transport.requests.map((q) => (q.body.events as unknown[]).length)
    expect(sizes[0]).toBe(3)
    expect(sizes.slice(1).every((n) => n < 3)).toBe(true)
    expect(r.store.batches()).toEqual([])
  })

  /* Scenario N7. */
  it("a single event too large is dropped with a warning", async () => {
    const r = rig({}, { start: false })
    r.transport.answers = [{ status: 413 }]
    r.client.start()
    await sendNow(r.client)
    expect(r.log.warnings.some((w) => w.includes("larger than the server accepts"))).toBe(true)
  })

  /* Scenario N8. */
  it("the envelope is built at each attempt with that attempt's time", async () => {
    const r = rig()
    r.transport.answers = [{ status: 503 }]
    await sendNow(r.client)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    const [first, second] = r.transport.requests
    expect(first!.body.sent_at).not.toBe(second!.body.sent_at)
    expect(second!.body).toMatchObject({ api_key: "hd_test", sdk: "js/0.0.0-test" })
    expect(second!.body).not.toHaveProperty("debug")
    expect(first!.url).toBe("https://api.example.test/v1/events")
  })

  /* Scenario N10. */
  it("the backlog drains one request at a time, new events wait for the interval", async () => {
    const r = rig()
    for (let i = 0; i < 150; i++) r.client.track("e")
    await sendNow(r.client)
    expect(r.transport.requests).toHaveLength(1)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(2)
    r.client.track("new")
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(2)
    r.clock.advance(SEND_INTERVAL_MS)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(3)
  })

  /* Scenario N10. */
  it("a development build sends every 2 seconds", async () => {
    const r = rig({ debug: true })
    await sendNow(r.client)
    r.client.track("e")
    r.clock.advance(DEBUG_SEND_INTERVAL_MS)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(2)
    expect(r.transport.requests[0]!.body).not.toHaveProperty("debug")
  })

  /* Scenario N11. */
  it("events the server refused are logged one warning each, and the batch is deleted", async () => {
    const r = rig()
    r.client.track("bad")
    r.transport.answers = [{ status: 202, body: JSON.stringify({ data: { refused: [{ index: 1, reason: "too old", field: "client_timestamp" }] } }) }]
    await sendNow(r.client)
    expect(r.log.warnings).toContain('The server refused the event "bad": too old (client_timestamp).')
    expect(r.store.batches()).toEqual([])

    r.client.track("fine")
    r.transport.answers = [{ status: 202, body: "not json" }]
    await sendNow(r.client)
    expect(r.log.warnings).toHaveLength(1)
  })

  /* Scenario N12. */
  it("a batch too large whose halves cannot be written waits a backoff and is split later", async () => {
    const r = rig()
    r.client.track("e")
    let full = true
    r.store.failWrites = (key) => full && key.endsWith("-a")
    r.transport.answers = [{ status: 413 }, { status: 413 }]
    await sendNow(r.client)
    expect(r.store.batches(), "the batch stays whole").toHaveLength(1)
    full = false
    await sendNow(r.client)
    expect(r.transport.requests, "a flush does not cut the backoff short").toHaveLength(1)
    r.clock.advance(MAX_BACKOFF_MS)
    for (let i = 0; i < 5; i++) await r.client.tick()
    const sizes = r.transport.requests.map((q) => (q.body.events as unknown[]).length)
    expect(sizes[1], "tried whole again after the backoff").toBeGreaterThanOrEqual(2)
    expect(sizes.slice(2).every((n) => n < sizes[1]!), "then in smaller requests").toBe(true)
    expect(r.store.batches(), "all of it sent").toEqual([])
  })

  /* Scenario N14. */
  it("a flush during a request sends right after the answer, one during a backoff when it ends", async () => {
    const r = rig()
    r.transport.hold = true
    const first = sendNow(r.client)
    r.client.track("during")
    r.client.flush()
    await Promise.resolve()
    r.transport.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    r.transport.release()
    await first
    expect(r.transport.requests).toHaveLength(2)

    r.transport.hold = false
    r.transport.answers = [{ status: 503 }]
    r.client.track("x")
    await sendNow(r.client)
    r.client.flush()
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(4)
  })

  /* Scenario D2. */
  it("the status tells the queued events, the last answer and the next try", async () => {
    const r = rig()
    r.client.track("e")
    expect(r.client.status().queued).toBe(2)
    r.transport.answers = [{ status: 503 }]
    await sendNow(r.client)
    const status = r.client.status()
    expect(status.sending.lastStatus).toBe(503)
    expect(status.sending.retryAt).toBeGreaterThan(r.clock.time)
  })

  /* Scenario D1: the address in the log shows a forgotten port, and never a password. */
  it("a failure names the server that gave no answer", async () => {
    expect(failure(0, "http://192.0.2.10/v1/events")).toBe("no answer from http://192.0.2.10")
    expect(failure(0, "http://me:secret@host:8080/v1/events")).toBe("no answer from http://host:8080")
    expect(failure(503, "http://host")).toBe("HTTP 503")

    const r = rig({ verboseLog: true })
    r.transport.answers = [{ status: 0 }]
    await sendNow(r.client)
    expect(r.log.infos.some((m) => m.startsWith("Sending 1 event(s) failed: no answer from https://api.example.test. Next try in "))).toBe(true)
  })

  /* Scenario D1. */
  it("the verbose log is quiet by default and names each event and send when on", async () => {
    const quiet = rig()
    quiet.client.track("e")
    await sendNow(quiet.client)
    expect(quiet.log.infos).toEqual([])

    const loud = rig({ verboseLog: true })
    loud.client.track("e")
    loud.online.value = false
    await sendNow(loud.client)
    await sendNow(loud.client)
    loud.online.value = true
    await sendNow(loud.client)
    expect(loud.log.infos).toContain('Queued "e".')
    expect(loud.log.infos.filter((m) => m.includes("offline"))).toHaveLength(1)
    expect(loud.log.infos.some((m) => m.startsWith("Sent 2 event(s)"))).toBe(true)
  })
})
