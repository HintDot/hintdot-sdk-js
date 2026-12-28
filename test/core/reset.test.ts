import { describe, expect, it } from "vitest"
import type { HttpResult } from "../../src/core/host"
import { rig, sendNow, type Rig } from "./fakes"

const EPOCH = 1765000000000

function answer(epoch: number): HttpResult {
  return { status: 202, body: `{"success":true,"data":{"accepted":1,"rejected":0,"refused":[],"data_epoch":${epoch}}}` }
}

/* The server's refusal of a batch made for another data epoch than its `epoch`. */
function refusal(epoch: number): HttpResult {
  return {
    status: 409,
    body: `{"success":false,"message":"The app's data was deleted.","code":"DATA_EPOCH_CHANGED","args":{"dataEpoch":${epoch}},"data":null}`,
  }
}

/* Sends what is queued, a game event among it, the server refusing it as made for deleted data. */
async function sendRefused(r: Rig, epoch: number, client = r.client): Promise<void> {
  client.track("ping")
  r.transport.answers.push(refusal(epoch))
  await sendNow(client)
}

/* Sends what is queued, a game event among it, the server answering with `epoch`. */
async function sendAnswered(r: Rig, epoch: number, client = r.client): Promise<void> {
  client.track("ping")
  r.transport.answers.push(answer(epoch))
  await sendNow(client)
}

/* The events sent from the `from`-th on, heartbeats and pings left out. */
function sentFrom(r: Rig, from: number): Record<string, unknown>[] {
  return r.transport.events().slice(from).filter((e) => e.name !== "heartbeat" && e.name !== "ping")
}

describe("the app's data deleted on the server", () => {
  /* Scenario X1. */
  it("another data epoch starts the session and first_launch again", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendAnswered(r, EPOCH)
    const before = r.transport.events().find((e) => e.name === "session_start")!
    await sendRefused(r, EPOCH + 1)
    const sent = r.transport.events().length

    await sendNow(r.client)

    const after = sentFrom(r, sent)
    expect(after.map((e) => e.name)).toEqual(["session_start", "first_launch"])
    expect(after.map((e) => e.session_num)).toEqual([1, 1])
    expect(after.map((e) => e.install_id)).toEqual([before.install_id, before.install_id])
    expect(after[0]!.session_id).not.toBe(before.session_id)
    expect(r.transport.names(), "the dropped session has no end").not.toContain("session_end")
  })

  /* Scenario X1: anonymous mode has no first_launch. */
  it("another data epoch in anonymous mode starts a session without first_launch", async () => {
    const r = rig()
    await sendAnswered(r, EPOCH)
    const before = r.transport.events().find((e) => e.name === "session_start")!
    await sendRefused(r, EPOCH + 1)
    const sent = r.transport.events().length
    await sendNow(r.client)

    const after = sentFrom(r, sent)
    expect(after.map((e) => e.name)).toEqual(["session_start"])
    expect(after[0]!.session_id).not.toBe(before.session_id)
  })

  /* Scenario X2. */
  it("another data epoch with no session open waits for the next", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendAnswered(r, EPOCH)
    /* The heartbeat of the step away is answered with the new epoch: the game is in the background. */
    r.transport.answers.push(refusal(EPOCH + 1))
    await r.client.onFocus(false)
    expect(r.transport.answers, "the answer was read").toEqual([])
    const sent = r.transport.events().length
    r.clock.advance(31 * 60_000)
    await sendNow(r.client)
    expect(sentFrom(r, sent).map((e) => e.name), "nobody is playing: no session, and none to end").toEqual([])

    await r.client.onFocus(true)
    await sendNow(r.client)

    const after = sentFrom(r, sent)
    expect(after.map((e) => e.name)).toEqual(["session_start", "first_launch"])
    expect(after.map((e) => e.session_num)).toEqual([1, 1])
  })

  /* Scenario X4. */
  it("every batch names the data epoch once known", async () => {
    const r = rig()
    await sendAnswered(r, EPOCH)
    await sendAnswered(r, EPOCH)

    expect(r.transport.requests.map((request) => request.body.data_epoch)).toEqual([undefined, EPOCH])
  })

  /* Scenario X1: what was queued for the deleted data is not sent, and another refusal stays a dropped batch. */
  it("a refusal for deleted data drops the queue without a warning", async () => {
    const r = rig()
    await sendAnswered(r, EPOCH)
    r.transport.hold = true
    r.client.track("menu_open")
    r.client.flush()
    const answered = r.client.tick()
    r.client.track("map_open")
    r.transport.answers.push(refusal(EPOCH + 1))
    r.transport.hold = false
    r.transport.release()
    await answered
    await sendNow(r.client)

    expect(r.transport.names(), "made for the deleted data").not.toContain("map_open")
    expect(r.log.warnings).toEqual([])

    r.client.track("shop_open")
    r.transport.answers.push({ status: 409, body: `{"success":false,"message":"Something else."}` })
    await sendNow(r.client)
    expect(r.log.warnings.some((w) => w.includes("HTTP 409"))).toBe(true)
  })

  /* Scenario X5: the messages outlive a refusal for deleted data, the one of the refused batch first. */
  it("a refusal for deleted data keeps the messages", async () => {
    const r = rig()
    await sendAnswered(r, EPOCH)
    r.transport.hold = true
    r.client.track("menu_open")
    r.client.sendFeedback("In the refused batch")
    r.client.flush()
    const answered = r.client.tick()
    r.client.track("map_open")
    r.client.sendFeedback("Behind the batch on the wire")
    /* Counted with the refused batch on the wire: the answer may send the next at once. */
    const events = r.transport.events().length
    const requests = r.transport.requests.length
    r.transport.answers.push(refusal(EPOCH + 1))
    r.transport.hold = false
    r.transport.release()
    await answered
    await sendNow(r.client)

    const after = sentFrom(r, events)
    expect(after.filter((e) => e.name === "feedback").map((e) => e.text))
      .toEqual(["In the refused batch", "Behind the batch on the wire"])
    expect(after.map((e) => e.name)).not.toContain("map_open")
    expect(after.map((e) => e.name)).not.toContain("menu_open")
    expect(new Set(r.transport.requests.slice(requests).map((request) => request.body.data_epoch)))
      .toEqual(new Set([EPOCH + 1]))
  })

  /* Scenario X1: an accepted answer with another epoch (the reset came while it was on its way) starts again too. */
  it("an accepted answer with another epoch starts the session again and keeps the queue", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendAnswered(r, EPOCH)
    const before = r.transport.events().find((e) => e.name === "session_start")!
    await sendAnswered(r, EPOCH + 1)
    const sent = r.transport.events().length
    await sendNow(r.client)

    const after = sentFrom(r, sent)
    expect(after.map((e) => e.name)).toEqual(["session_start", "first_launch"])
    expect(after[0]!.session_id).not.toBe(before.session_id)
    expect(after[0]!.session_num).toBe(1)
  })

  /* Scenario X3. */
  it("the first data epoch keeps the session", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendAnswered(r, EPOCH)
    await sendAnswered(r, EPOCH)
    const sent = r.transport.events().length
    r.client.track("map_open")
    await sendNow(r.client)

    expect(sentFrom(r, sent).map((e) => [e.name, e.session_num])).toEqual([["map_open", 1]])
  })

  /* Scenario X1 in another tab: its session lost its start too, and the count the first tab cleared stays cleared. */
  it("another tab's new data epoch starts this tab's session again", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendAnswered(r, EPOCH)
    const other = r.reopen({}, "tab-b")
    await sendRefused(r, EPOCH + 1, other)
    await sendNow(other)
    const sent = r.transport.events().length

    r.client.syncState()
    await sendNow(r.client)

    const after = sentFrom(r, sent)
    expect(after.map((e) => e.name)).toEqual(["session_start"])
    expect(after[0]!.session_num, "the other tab's new session is number 1").toBe(2)
  })
})
