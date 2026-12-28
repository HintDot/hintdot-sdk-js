import { describe, expect, it } from "vitest"
import { FeedbackRules } from "../../src/core/feedback"
import { jpegSize, screenshotProblem } from "../../src/core/screenshot"
import type { HttpResult } from "../../src/core/host"
import { MAX_BACKOFF_MS } from "../../src/core/sendPolicy"
import { rig, sendNow, type Rig } from "./fakes"

/* A JPEG header that declares `width` x `height`, padded to `size` bytes: the SDK reads only the header. */
function jpeg(width = 1280, height = 720, size = 64, mark = 1): Uint8Array {
  const bytes = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, mark, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]
  while (bytes.length < size - 2) bytes.push(0)
  bytes.push(0xff, 0xd9)
  return Uint8Array.from(bytes)
}

const isMessage = (e: Record<string, unknown>) => e.name === FeedbackRules.eventName

/* A started client in full mode with consent, its first batch sent. */
async function collecting(maxFeedbackFilesMb = 200): Promise<Rig> {
  const r = rig({ mode: "full", maxFeedbackFilesMb })
  r.client.setConsent(true)
  await sendNow(r.client)
  return r
}

/* Sends a message with the kept picture: one tick sends it and, once stored, its picture. Returns its event id. */
async function sendWithPicture(r: Rig, text = "The boss froze"): Promise<string> {
  r.client.sendFeedback(text, "bug", null, false, true)
  await r.client.tick()
  return r.transport.events().filter(isMessage).at(-1)!.event_id as string
}

describe("feedback screenshots", () => {
  /* Scenario P11. */
  it("a new capture replaces the kept one, and a send takes it", async () => {
    const r = await collecting()
    r.client.keepScreenshot(jpeg(1280, 720, 64, 1))
    r.client.keepScreenshot(jpeg(1280, 720, 64, 2))
    const id = await sendWithPicture(r)

    expect(r.transport.jpegs).toHaveLength(1)
    expect(r.transport.jpegs[0]!.jpeg, "the newest capture").toEqual(jpeg(1280, 720, 64, 2))
    expect(r.transport.jpegs[0]!.url).toBe(`https://api.example.test/v1/feedback/${id}/screenshot`)

    await sendWithPicture(r, "again")
    expect(r.transport.jpegs, "the send took it: the next has none").toHaveLength(1)
  })

  /* Scenario P12. */
  it("a picture goes only when the send attaches it", async () => {
    const r = await collecting()
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("No picture")
    await r.client.tick()
    expect(r.transport.jpegs, "off by default").toEqual([])

    await sendWithPicture(r, "With the check but no capture")
    expect(r.transport.jpegs, "the send without the check dropped the kept picture").toEqual([])
    expect(r.log.warnings, "no capture is no problem").toEqual([])
  })

  /* Scenario P13. */
  it("the picture goes in its own request after its message was stored", async () => {
    const r = await collecting()
    r.client.keepScreenshot(jpeg())
    r.transport.hold = true
    r.client.sendFeedback("The boss froze", null, null, false, true)
    const first = r.client.tick()
    await Promise.resolve()
    await r.client.tick()
    expect(r.transport.jpegs, "not while its message is on the wire").toEqual([])
    expect(JSON.stringify(r.transport.requests.at(-1)!.body), "never inside the batch").not.toContain("screenshot")

    r.transport.hold = false
    r.transport.release()
    await first
    expect(r.transport.jpegs).toHaveLength(1)
    expect(r.transport.jpegs[0]!.apiKey).toBe("hd_test")
  })

  /* Scenario P13: a message refused or dropped takes its picture with it. */
  it("a refused or dropped message drops its picture", async () => {
    const r = await collecting()
    r.transport.answers.push({ status: 202, body: `{"success":true,"data":{"accepted":0,"rejected":1,"refused":[{"index":0,"reason":"x"}]}}` })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r, "refused")
    r.transport.answers.push({ status: 400 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r, "dropped")
    await r.client.tick()

    expect(r.transport.jpegs).toEqual([])
    expect(r.pictures.values.size, "gone from the store too").toBe(0)
  })

  /* Scenario P14. */
  it("an upload is retried on 429 and 503 after its wait", async () => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status: 503, retryAfterMs: 60_000 }, { status: 429 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    expect(r.transport.jpegs).toHaveLength(1)

    r.clock.advance(59_000)
    await r.client.tick()
    expect(r.transport.jpegs, "Retry-After holds").toHaveLength(1)
    r.clock.advance(2_000)
    await r.client.tick()
    expect(r.transport.jpegs).toHaveLength(2)

    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(r.transport.jpegs, "a 429 waits a backoff, then goes").toHaveLength(3)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(r.transport.jpegs, "the 201 ended it").toHaveLength(3)
  })

  /* Scenario P14: 409 (the app's settings or the player's day), 400, 404 and 413 drop it with a warning. */
  it.each([[409, true], [400, true], [404, true], [413, true]])("an upload ends on HTTP %i", async (status, warns) => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()

    expect(r.transport.jpegs, "never retried").toHaveLength(1)
    expect(r.pictures.values.size).toBe(0)
    expect(r.log.warnings.some((w) => w.includes(`HTTP ${status}`))).toBe(warns)
  })

  /* Scenario P14: 401. */
  it("an unknown key stops uploads and keeps the picture for the next load", async () => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status: 401 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()

    expect(r.transport.jpegs).toHaveLength(1)
    expect(r.log.warnings.some((w) => w.includes("HTTP 401"))).toBe(true)
    expect(r.pictures.values.size, "kept for the next load").toBe(1)
  })

  /* Scenario P15. */
  it("with consent a picture waits in the store for the next load", async () => {
    const r = await collecting()
    r.online.value = false
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("Offline", null, null, false, true)
    await r.client.tick()
    expect(r.pictures.values.size).toBe(1)
    r.client.quit()

    r.online.value = true
    const next = r.reopen()
    await sendNow(next)
    const sent = r.transport.events()
    expect(sent.some(isMessage), "the message goes first").toBe(true)
    expect(r.transport.jpegs).toHaveLength(1)
    expect(r.transport.jpegs[0]!.jpeg).toEqual(jpeg())
    expect(r.pictures.values.size, "deleted once uploaded").toBe(0)
  })

  /* Scenario P15: a message stored before the page closed sends its picture at the next load, before any batch. */
  it("a stored message's picture goes at the next load", async () => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status: 0 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    r.client.quit()
    expect(r.pictures.values.get([...r.pictures.values.keys()][0]!)?.ready).toBe(true)

    const next = r.reopen()
    await next.tick()
    expect(r.transport.jpegs).toHaveLength(2)
  })

  const MB = 1024 * 1024

  /* Sends `count` messages offline, each with a picture of `size` bytes marked 1, 2, 3... */
  async function sendPictures(r: Rig, count: number, size: number): Promise<void> {
    r.online.value = false
    for (let i = 1; i <= count; i++) {
      r.clock.advance(20_000)
      r.client.keepScreenshot(jpeg(1280, 720, size, i))
      r.client.sendFeedback(`message ${i}`, null, null, false, true)
    }
    await r.client.tick()
  }

  /* The marks of the pictures uploaded once the device is online again, in their order. */
  async function uploadedMarks(r: Rig, client = r.client): Promise<number[]> {
    r.online.value = true
    for (let i = 0; i < 12; i++) await sendNow(client)
    return r.transport.jpegs.map((j) => j.jpeg[6]!)
  }

  /* Scenario P15: no number of files is too many. */
  it("every picture waits while their size fits", async () => {
    const r = await collecting()
    await sendPictures(r, 10, 1000)

    expect(r.pictures.values.size).toBe(10)
    expect(r.log.warnings).toEqual([])
    expect(await uploadedMarks(r)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  })

  /* Scenario P30: past the size in the store the oldest file goes, its text does not. */
  it("past the size in the store the oldest file goes and its text stays", async () => {
    const r = await collecting(1)
    await sendPictures(r, 3, MB * 0.4)

    expect(r.pictures.values.size).toBe(2)
    expect(r.log.warnings).toHaveLength(1)
    expect(r.log.warnings[0]).toContain("more than 1 MB")
    expect(await uploadedMarks(r)).toEqual([2, 3])
    expect(r.transport.events().filter(isMessage)).toHaveLength(3)
  })

  /* Scenario P30: the newest message's file is kept whatever its size, or it could never be sent. */
  it("the newest message's file is kept whatever its size", async () => {
    const r = await collecting(1)
    await sendPictures(r, 2, MB * 3)

    expect(r.pictures.values.size).toBe(1)
    expect(await uploadedMarks(r)).toEqual([2])
  })

  /* Scenario P30: the files an earlier page left count too, the oldest first. */
  it("files of an earlier page count too", async () => {
    const r = await collecting()
    await sendPictures(r, 3, MB * 0.4)
    r.client.quit()
    const next = r.reopen({ maxFeedbackFilesMb: 1 })
    await next.tick()

    expect(r.pictures.values.size).toBe(2)
    expect(await uploadedMarks(r, next)).toEqual([2, 3])
  })

  /* Scenario P30: without consent the files are in memory, at most 25 MB of them. */
  it("without consent the files in memory take at most 25 MB", async () => {
    const r = rig({ mode: "full" })
    await sendPictures(r, 3, MB * 10)

    expect(r.log.warnings).toHaveLength(1)
    expect(r.log.warnings[0]).toContain("more than 25 MB")
    expect(r.pictures.values.size).toBe(0)
    expect(await uploadedMarks(r)).toEqual([2, 3])
  })

  /* Scenario P15: a "no" or an opt-out deletes them with the queue. */
  it.each([false, true])("a no or an opt-out deletes the stored pictures (opt-out: %s)", async (optOut) => {
    const r = await collecting()
    r.online.value = false
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("Offline", null, null, false, true)
    await r.client.tick()
    expect(r.pictures.values.size).toBe(1)

    if (optOut) r.client.setOptOut(true)
    else r.client.setConsent(false)
    await r.client.tick()
    expect(r.pictures.values.size).toBe(0)
  })

  /* Scenario P15: a picture that could not be written waits in memory, and a "no" or an opt-out drops it too. */
  it.each([false, true])("a no or an opt-out drops a picture that could not be written (opt-out: %s)", async (optOut) => {
    const r = await collecting()
    r.pictures.failWrites = true
    r.transport.jpegAnswers.push({ status: 503 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    expect(r.transport.jpegs, "it waits in memory for a retry").toHaveLength(1)

    if (optOut) r.client.setOptOut(true)
    else r.client.setConsent(false)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(r.transport.jpegs, "nothing leaves after the player said no").toHaveLength(1)
  })

  /* Scenario P15: another tab's "no" reaches this tab's pictures. */
  it("a no in another tab deletes the pictures here", async () => {
    const r = await collecting()
    r.online.value = false
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("Offline", null, null, false, true)
    await r.client.tick()
    const other = r.reopen()
    other.setConsent(false)
    r.client.syncState()
    await r.client.tick()
    await other.tick()

    r.online.value = true
    await r.client.tick()
    expect(r.pictures.values.size).toBe(0)
    expect(r.transport.jpegs).toEqual([])
  })

  /*
   * Scenario X5: the app's data deleted on the server drops the queue but the players' messages, the one in the
   * refused batch and the one behind it, and keeps their pictures. They go again with the new epoch.
   */
  it("a refusal for deleted data keeps the messages and their pictures", async () => {
    const r = await collecting()
    r.transport.answers.push({ status: 202, body: `{"success":true,"data":{"data_epoch":1765000000000}}` })
    r.client.track("menu_open")
    await sendNow(r.client)
    r.client.track("map_open")
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("In the refused batch", null, null, false, true)
    r.transport.hold = true
    const onTheWire = sendNow(r.client)
    await Promise.resolve()
    r.client.track("shop_open")
    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("Behind the batch on the wire", null, null, false, true)
    r.transport.answers.push({ status: 409, body: `{"success":false,"code":"DATA_EPOCH_CHANGED","args":{"dataEpoch":1766000000000}}` })
    r.transport.hold = false
    r.transport.release()
    await onTheWire
    await r.client.tick()

    const last = r.transport.requests.at(-1)!.body
    expect(last.data_epoch, "the messages went again with the new epoch").toBe(1766000000000)
    const sent = last.events as Record<string, unknown>[]
    expect(sent.filter(isMessage).map((e) => e.text)).toEqual(["In the refused batch", "Behind the batch on the wire"])
    expect(sent.map((e) => e.name)).not.toContain("map_open")
    expect(sent.map((e) => e.name)).not.toContain("shop_open")
    expect(r.transport.jpegs, "their pictures were kept and went").toHaveLength(2)
    expect(r.pictures.values.size).toBe(0)
  })

  /* Scenario P16. */
  it.each(["before the answer", "after a no", "after an opt-out"])("without consent the picture lives in memory only: %s", async (how) => {
    const r = rig({ mode: "full" })
    if (how !== "before the answer") {
      r.client.setConsent(true)
      if (how === "after a no") r.client.setConsent(false)
      else r.client.setOptOut(true)
    }
    r.transport.jpegAnswers.push({ status: 503 })
    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    expect(r.transport.jpegs).toHaveLength(1)
    expect(r.pictures.values.size, "never in the store").toBe(0)

    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()
    expect(r.transport.jpegs, "retried while the page lives").toHaveLength(2)
  })

  /* Scenario P17. */
  it("a failed capture sends the text alone", async () => {
    const r = await collecting()
    r.client.keepScreenshot(jpeg())
    r.client.keepScreenshot(null)
    await sendWithPicture(r)

    expect(r.transport.jpegs).toEqual([])
    expect(r.transport.events().some(isMessage), "the message still went").toBe(true)
  })

  /* Scenario P18. */
  it("a picture that is no JPEG is not uploaded, and the message goes", async () => {
    const r = await collecting()
    r.client.keepScreenshot(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
    await sendWithPicture(r)

    expect(r.transport.jpegs).toEqual([])
    expect(r.log.warnings).toHaveLength(1)
    expect(r.log.warnings[0]).toContain("not a JPEG")
  })

  /* Scenario P18: how large a picture may be is the server's to say, and its reason reaches the developer. */
  it("the server decides how large a picture may be", async () => {
    const r = await collecting()
    r.transport.jpegAnswers.push({ status: 413, body: `{"success":false,"message":"This file is at most 10 MB."}` })
    r.client.keepScreenshot(jpeg(9000, 100, 12 * MB))
    await sendWithPicture(r)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()

    expect(r.transport.jpegs, "offered once").toHaveLength(1)
    expect(r.log.warnings.at(-1)).toContain("HTTP 413")
    expect(r.log.warnings.at(-1)).toContain("This file is at most 10 MB.")
  })

  /* Scenario P18: the size comes from the frame header, past the segments before it. */
  it("reads the size from the frame header", () => {
    expect(jpegSize(jpeg(720, 1280))).toEqual({ width: 720, height: 1280 })
    expect(screenshotProblem(jpeg(4096, 4096))).toBeNull()
    expect(jpegSize(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull()
  })
})

describe("pictures and saves in two lanes", () => {
  const isSave = (url: string) => url.endsWith("/save")

  /* Sends a message with a captured save and no picture. */
  async function sendSave(r: Rig): Promise<void> {
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Lost my save", "bug", null, false, false, true)
    await r.client.tick()
  }

  /* Lets the uploads started without being awaited reach the transport. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  /* Scenario P32. */
  it("a failing save does not hold a later picture", async () => {
    const r = await collecting()
    r.transport.fileAnswer = (url) => (isSave(url) ? { status: 503 } : undefined)
    await sendSave(r)
    expect(r.transport.files.filter((f) => isSave(f.url)), "tried once").toHaveLength(1)

    r.client.keepScreenshot(jpeg())
    const id = await sendWithPicture(r)

    expect(r.transport.jpegs.map((j) => j.url), "the picture went during the save's backoff")
      .toEqual([`https://api.example.test/v1/feedback/${id}/screenshot`])
    expect(r.transport.files.filter((f) => isSave(f.url)), "the save keeps its own backoff").toHaveLength(1)
  })

  /* Scenario P32. */
  it("a save on the wire does not hold a picture", async () => {
    const r = await collecting()
    let finish: (result: HttpResult) => void = () => undefined
    r.transport.fileAnswer = (url) => (isSave(url) ? new Promise<HttpResult>((resolve) => { finish = resolve }) : undefined)
    r.client.setFeedbackSaveProvider(() => ({ data: "x" }))
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Lost my save", "bug", null, false, false, true)
    void r.client.tick()
    await settle()
    expect(r.transport.files.filter((f) => isSave(f.url)), "the save is on the wire").toHaveLength(1)

    r.client.keepScreenshot(jpeg())
    r.client.sendFeedback("And the boss froze", "bug", null, false, true)
    void r.client.tick()
    await settle()
    await r.client.tick()

    expect(r.transport.jpegs, "the picture did not wait for the save").toHaveLength(1)
    finish({ status: 201 })
    await settle()
  })

  /* Scenario P32. */
  it("an unknown key on a save stops the pictures too", async () => {
    const r = await collecting()
    r.transport.fileAnswer = (url) => (isSave(url) ? { status: 401 } : undefined)
    await sendSave(r)

    r.client.keepScreenshot(jpeg())
    await sendWithPicture(r)
    r.clock.advance(MAX_BACKOFF_MS)
    await r.client.tick()

    expect(r.transport.jpegs, "nothing more until the next page load").toEqual([])
  })
})
