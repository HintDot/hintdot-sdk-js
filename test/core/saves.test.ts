import { describe, expect, it } from "vitest"
import { AttachmentUploads } from "../../src/core/attachmentUploads"
import { FeedbackRules } from "../../src/core/feedback"
import { SaveRules, cleanSaveName } from "../../src/core/save"
import { MAX_BACKOFF_MS } from "../../src/core/sendPolicy"
import { rig, sendNow, type Rig } from "./fakes"

const isMessage = (e: Record<string, unknown>) => e.name === FeedbackRules.eventName

async function collecting(): Promise<Rig> {
  const r = rig({ mode: "full" })
  r.client.setConsent(true)
  await sendNow(r.client)
  return r
}

/* Sends a message with the kept save: one tick sends it and, once stored, its save. Returns its event id. */
async function sendWithSave(r: Rig, text = "The boss froze", attachSave = true): Promise<string> {
  r.client.sendFeedback(text, "bug", null, false, false, attachSave)
  await r.client.tick()
  return r.transport.events().filter(isMessage).at(-1)!.event_id as string
}

function saves(r: Rig) {
  return r.transport.files.filter((f) => f.url.endsWith("/save"))
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new TextDecoder().decode(await new Response(stream).arrayBuffer())
}

describe("feedback save files", () => {
  /* Scenario P23. */
  it("a capture calls the provider once, and the send takes the save", async () => {
    const r = await collecting()
    let calls = 0
    r.client.setFeedbackSaveProvider(() => {
      calls++
      return { name: "slot1.json", data: '{"level":3}' }
    })

    const size = await r.client.captureFeedbackSave()
    const id = await sendWithSave(r)

    expect(calls).toBe(1)
    expect(saves(r)).toHaveLength(1)
    expect(saves(r)[0]!.url).toBe(`https://api.example.test/v1/feedback/${id}/save`)
    expect(saves(r)[0]!.contentType).toBe("application/gzip")
    expect(size, "the size after compression").toBe(saves(r)[0]!.body.length)
    expect(await gunzip(saves(r)[0]!.body)).toBe('{"level":3}')

    await sendWithSave(r, "again")
    expect(saves(r), "the send took it: the next has none").toHaveLength(1)
    expect(r.pictures.values.size, "deleted once uploaded").toBe(0)
  })

  /* Scenario P23. */
  it("a save goes only when the send attaches it, and a new capture replaces the kept one", async () => {
    const r = await collecting()
    let content = "first"
    r.client.setFeedbackSaveProvider(() => ({ data: content }))
    await r.client.captureFeedbackSave()
    await sendWithSave(r, "No save", false)
    expect(saves(r), "off by default").toEqual([])

    await r.client.captureFeedbackSave()
    content = "second"
    await r.client.captureFeedbackSave()
    await sendWithSave(r)
    expect(await gunzip(saves(r)[0]!.body), "the newest capture").toBe("second")
  })

  /* Scenario P24. */
  it("a capture without a save resolves -1, and the text still goes", async () => {
    const r = await collecting()
    expect(await r.client.captureFeedbackSave(), "no provider").toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("No feedback save provider")

    r.client.setFeedbackSaveProvider(() => {
      throw new Error("quota")
    })
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("quota")

    r.client.setFeedbackSaveProvider(() => ({ data: 42 as unknown as string }))
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("not a string")

    r.client.setFeedbackSaveProvider(() => Promise.reject(new Error("idb gone")))
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("idb gone")

    const warned = r.log.warnings.length
    r.client.setFeedbackSaveProvider(() => null)
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings, "no save now is no problem").toHaveLength(warned)

    await sendWithSave(r)
    expect(r.transport.events().filter(isMessage)).toHaveLength(1)
    expect(saves(r)).toEqual([])
  })

  /* Scenario P25: the data is copied when captured, so the game changing its buffer after does not change the upload. */
  it("bytes changed after the capture do not change the upload", async () => {
    const r = await collecting()
    const buffer = new TextEncoder().encode("before")
    r.client.setFeedbackSaveProvider(() => ({ data: buffer }))
    const captured = r.client.captureFeedbackSave()
    buffer.set(new TextEncoder().encode("after!"))
    await captured
    await sendWithSave(r)
    expect(await gunzip(saves(r)[0]!.body)).toBe("before")
  })

  /* Scenario P26: a gzip that stays over the limit is not kept. */
  it("a save over 50 MB after compression is not kept", async () => {
    const r = await collecting()
    r.host.gzip = async () => new Uint8Array(SaveRules.maxBytes + 1)
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("larger than 50 MB")
    await sendWithSave(r)
    expect(saves(r)).toEqual([])
  })

  /* Scenario P26: a browser without CompressionStream takes no save. */
  it("a browser that cannot compress takes no save", async () => {
    const r = await collecting()
    r.host.gzip = null
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    expect(await r.client.captureFeedbackSave()).toBe(-1)
    expect(r.log.warnings.at(-1)).toContain("cannot compress")
  })

  /* Scenario P27. */
  it("a save goes with its name and time", async () => {
    const r = await collecting()
    r.client.setFeedbackSaveProvider(() => ({ name: "сейв 1/2.json", data: "x", savedAt: new Date(Date.UTC(2026, 11, 23, 14, 2)) }))
    await r.client.captureFeedbackSave()
    await sendWithSave(r)
    expect(saves(r)[0]!.headers).toEqual({
      "X-File-Name": encodeURIComponent("сейв 1_2.json"),
      "X-Saved-At": "2026-12-23T14:02:00.000Z",
    })
  })

  /* Scenario P27: without its own time a save has the capture's, without a name "save". */
  it("a save without a time or name takes the capture's time and save", async () => {
    const r = await collecting()
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    const capturedAt = r.clock.now()
    await r.client.captureFeedbackSave()
    r.clock.advance(30_000)
    await sendWithSave(r)
    expect(saves(r)[0]!.headers).toEqual({ "X-File-Name": "save", "X-Saved-At": new Date(capturedAt).toISOString() })
  })

  /* Scenario P27 with P16: without consent the save lives in memory only. */
  it("without consent the save lives in memory only", async () => {
    const r = rig({ mode: "full" })
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Held", null, null, false, false, true)
    await r.client.tick()
    await r.client.tick()
    expect(saves(r)).toHaveLength(1)
    expect(r.pictures.values.size, "nothing in the browser's storage").toBe(0)
  })

  /* Scenario P28: the message does not wait for a save still compressing. */
  it("a message goes at once, its save once it is compressed", async () => {
    const r = await collecting()
    let finish: (bytes: Uint8Array) => void = () => undefined
    r.host.gzip = () => new Promise((resolve) => (finish = resolve))
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    const captured = r.client.captureFeedbackSave()
    await sendWithSave(r)
    expect(r.transport.events().filter(isMessage), "the message went").toHaveLength(1)
    expect(saves(r), "the save is still compressing").toEqual([])

    finish(Uint8Array.from([0x1f, 0x8b, 8, 0]))
    await captured
    await r.client.tick()
    expect(saves(r)).toHaveLength(1)
  })

  /* Scenario P30. */
  it("a newer save drops the older waiting one", async () => {
    const r = await collecting()
    r.online.value = false
    let content = "first"
    r.client.setFeedbackSaveProvider(() => ({ data: content }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("One", null, null, false, false, true)
    content = "second"
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Two", null, null, false, false, true)
    await r.client.tick()

    expect(r.log.warnings.some((w) => w.includes("More than 1 feedback save file wait"))).toBe(true)
    expect(r.client.status().saves).toBe(1)
    r.online.value = true
    await r.client.tick()
    await r.client.tick()
    expect(saves(r).map((f) => f.url)).toHaveLength(1)
    expect(await gunzip(saves(r)[0]!.body)).toBe("second")
  })

  /* Scenario P15 for a save: with consent it waits in the browser's storage with its name and time. */
  it("with consent a save waits for the next page load", async () => {
    const r = await collecting()
    r.online.value = false
    r.client.setFeedbackSaveProvider(() => ({ name: "slot1.json", data: "x", savedAt: Date.UTC(2026, 11, 23, 14, 2) }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Offline", null, null, false, false, true)
    await r.client.tick()
    expect([...r.pictures.values.keys()].some((k) => k.startsWith("save:"))).toBe(true)

    r.online.value = true
    const next = r.reopen()
    await next.tick()
    await next.tick()
    expect(saves(r)).toHaveLength(1)
    expect(saves(r)[0]!.headers).toEqual({ "X-File-Name": "slot1.json", "X-Saved-At": "2026-12-23T14:02:00.000Z" })
  })

  /* Scenario P14 for a save: a 409 is dropped with the reason. */
  it("a refused save is dropped with the reason", async () => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status: 409 })
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    await r.client.captureFeedbackSave()
    await sendWithSave(r)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(saves(r), "not retried").toHaveLength(1)
    expect(r.log.warnings.at(-1)).toContain("day's limit set in the app's settings")
  })

  /* A "no" drops the waiting saves and the kept capture. */
  it("a no drops the waiting and the kept save", async () => {
    const r = await collecting()
    r.online.value = false
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Offline", null, null, false, false, true)
    await r.client.captureFeedbackSave()
    r.client.setConsent(false)
    await r.client.tick()
    expect(r.client.status().saves).toBe(0)
    expect(r.pictures.values.size).toBe(0)
  })

  it("cleans a name for the server", () => {
    expect(cleanSaveName("  a/b\\c\n.json ")).toBe("a_b_c_.json")
    expect(cleanSaveName("")).toBe("save")
    expect(cleanSaveName("😀".repeat(60)).length).toBeLessThanOrEqual(SaveRules.maxNameLength)
    expect(AttachmentUploads.maxSaves).toBe(1)
  })
})
