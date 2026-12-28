import { describe, expect, it } from "vitest"
import type { HintDotClient } from "../../src/core/client"
import type { HttpResult } from "../../src/core/host"
import { rig, sendNow, type Rig } from "./fakes"

/* The header of a 1280 x 720 JPEG: the SDK reads no more of it. */
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03,
  0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9])

const REFUSED: HttpResult = {
  status: 202,
  body: `{"success":true,"data":{"accepted":0,"rejected":1,"refused":[{"index":0,"reason":"x"}]}}`,
}

/* Two open tabs with consent, their first events sent. */
async function twoTabs(): Promise<{ r: Rig; other: HintDotClient }> {
  const r = rig({ mode: "full" })
  r.client.setConsent(true)
  const other = r.reopen({}, "tab-b")
  await sendNow(r.client)
  await sendNow(other)
  return { r, other }
}

/* The first tab writes a message with a picture and a save while offline: all three wait in the shared stores. */
async function writeOffline(r: Rig): Promise<void> {
  r.online.value = false
  r.client.setFeedbackSaveProvider(() => ({ name: "slot1.json", data: "{}" }))
  await r.client.captureFeedbackSave()
  r.client.keepScreenshot(JPEG)
  r.client.sendFeedback("The boss froze", "bug", null, false, true, true)
  await r.client.tick()
  expect(r.pictures.values.size, "the picture and the save wait").toBe(2)
  r.online.value = true
}

const uploads = (r: Rig) => r.transport.files.map((f) => f.url.slice(f.url.lastIndexOf("/") + 1)).sort()

describe("feedback files across tabs", () => {
  /* Scenario T9. */
  it("the tab that sends another tab's message uploads its files", async () => {
    const { r, other } = await twoTabs()
    await writeOffline(r)
    await sendNow(other)
    await sendNow(r.client)

    expect(uploads(r), "each once").toEqual(["save", "screenshot"])
    expect(r.pictures.values.size, "deleted once uploaded").toBe(0)
  })

  /* Scenario T9. */
  it("a tab closed before the upload leaves the files ready for the next load", async () => {
    const { r, other } = await twoTabs()
    await writeOffline(r)
    r.transport.fileAnswer = () => ({ status: 503 })
    await sendNow(other)
    r.transport.fileAnswer = undefined
    r.transport.files.length = 0
    await r.reopen({}, "tab-c").tick()

    expect(uploads(r)).toEqual(["save", "screenshot"])
  })

  /* Scenario T9. */
  it.each([["refused", REFUSED], ["dropped", { status: 400 }]])(
    "another tab's %s message takes its files with it", async (_, answer) => {
      const { r, other } = await twoTabs()
      await writeOffline(r)
      /* The message goes alone, so the refused index is its own. */
      const batches = r.store.batches()
      expect(r.store.queued().filter((e) => e.name === "feedback")).toHaveLength(1)
      for (const key of batches) {
        const message = r.store.values.get(key)!.split("\n").filter((line) => line.includes(`"name":"feedback"`))
        if (message.length > 0) r.store.values.set(key, message.join("\n"))
        else r.store.values.delete(key)
      }
      r.transport.answers.push(answer)
      await sendNow(other)

      expect(uploads(r)).toEqual([])
      expect(r.pictures.values.size).toBe(0)
    })

  /* Scenario T9. */
  it("a save another tab uploaded takes no place from the next one", async () => {
    const { r, other } = await twoTabs()
    await writeOffline(r)
    await sendNow(other)
    await r.client.captureFeedbackSave()
    r.client.sendFeedback("Again", "bug", null, false, false, true)
    await sendNow(r.client)

    expect(uploads(r)).toEqual(["save", "save", "screenshot"])
    expect(r.log.warnings, "nothing was dropped").toEqual([])
  })
})
