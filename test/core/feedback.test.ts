import { describe, expect, it } from "vitest"
import { Dispatcher } from "../../src/core/dispatcher"
import { FeedbackRules, LogTail, scrubPaths } from "../../src/core/feedback"
import { EventQueue } from "../../src/core/queue"
import { EventRules } from "../../src/core/rules"
import { FakeClock, FakeStore, TestLog, rig, seeded, sendNow, withBeacon, type Rig } from "./fakes"

const isMessage = (e: Record<string, unknown>) => e.name === FeedbackRules.eventName

/* The server's answer to an accepted batch: it names the app's data epoch every time. */
const ACCEPTED = { status: 202, body: `{"success":true,"data":{"accepted":1,"rejected":0,"refused":[],"data_epoch":1765000000000}}` }

/* A started client whose first batch is sent: full mode after a yes, or anonymous. */
async function collecting(mode: "full" | "anonymous" = "full"): Promise<Rig> {
  const r = rig({ mode })
  if (mode === "full") r.client.setConsent(true)
  await sendNow(r.client)
  return r
}

function lastMessage(r: Rig): Record<string, unknown> {
  return r.transport.events().filter(isMessage).at(-1)!
}

describe("player feedback", () => {
  /* Scenario P1. */
  it("a message goes with the next tick, with its text and category", async () => {
    const r = await collecting()
    const before = r.transport.requests.length
    r.client.sendFeedback("The boss froze\nafter the second phase", "bug", { level: "4" })
    await r.client.tick()

    expect(r.transport.requests, "not at the interval").toHaveLength(before + 1)
    const message = lastMessage(r)
    expect(message.text).toBe("The boss froze\nafter the second phase")
    expect(message.props).toEqual({ level: "4", category: "bug" })
    expect(message.log, "no details unless the player ticks the check").toBeUndefined()
  })

  /* Scenario P1: offline. */
  it("a message waits in the stored queue while offline", async () => {
    const r = await collecting()
    r.online.value = false
    r.client.sendFeedback("Saved game lost")
    await r.client.tick()
    expect(r.store.queued().some(isMessage)).toBe(true)

    r.online.value = true
    await r.client.tick()
    expect(lastMessage(r).text).toBe("Saved game lost")
  })

  /* Scenario P2. */
  it.each([undefined, null, "", "  \n\t ", 42])("a blank message is not sent: %j", async (text) => {
    const r = await collecting()
    r.client.sendFeedback(text, "bug")
    await sendNow(r.client)

    expect(r.transport.events().some(isMessage)).toBe(false)
    expect(r.log.warnings.some((w) => w.includes("without text"))).toBe(true)
  })

  /* Scenario P3. */
  it("a long message is cut outside a surrogate pair", async () => {
    const r = await collecting()
    const head = "a".repeat(FeedbackRules.maxTextLength - 1)
    r.client.sendFeedback(`${head}😀tail`)
    await r.client.tick()

    expect(lastMessage(r).text, "the pair is not split").toBe(head)
    expect(r.log.warnings.some((w) => w.includes("sent cut"))).toBe(true)
  })

  /* Scenario P4. */
  it("an unknown category is left out and the text still goes", async () => {
    const r = await collecting()
    r.client.sendFeedback("Too hard", "crash", { category: "bug" })
    await r.client.tick()

    const message = lastMessage(r)
    expect(message.text).toBe("Too hard")
    expect(message.props, "nor the game's own category property").toEqual({})
    expect(r.log.warnings.some((w) => w.includes("'crash'"))).toBe(true)
  })

  /* Scenario P4: each category of the server's list goes as given. */
  it.each(["bug", "idea", "other"])("the category %s goes as given", async (category) => {
    const r = await collecting()
    r.client.sendFeedback("A message", category)
    await r.client.tick()

    expect(lastMessage(r).props).toEqual({ category })
    expect(r.log.warnings).toEqual([])
  })

  /* Scenario P4: properties that break the rules are left out, the text still goes. */
  it("bad properties are left out and the text still goes", async () => {
    const r = await collecting()
    r.client.sendFeedback("Hi", "other", { "bad key": 1 })
    await r.client.tick()

    expect(lastMessage(r).props).toEqual({ category: "other" })
    expect(r.log.warnings.some((w) => w.includes("without its properties"))).toBe(true)
  })

  /* Scenario P5. */
  it("the log goes only when the player attaches it", async () => {
    const r = await collecting()
    for (let i = 0; i < 200; i++) r.client.addLogLine(`line ${i} of the game's log, padded to make it longer`)
    r.client.addLogLine("Saving to C:\\Users\\Jane Doe\\AppData\\Game\\save1.dat")
    r.client.sendFeedback("Without details")
    r.client.sendFeedback("With details", null, null, true)
    await r.client.tick()

    const [without, withDetails] = r.transport.events().filter(isMessage)
    expect(without!.log).toBeUndefined()
    const log = withDetails!.log as string
    expect(log.length).toBeLessThanOrEqual(LogTail.maxLength)
    expect(log, "the newest kept, the path cut to its file name").toMatch(/Saving to save1\.dat$/)
    expect(log).not.toContain("Jane")
    expect(log, "the oldest dropped").not.toContain("line 0 ")
  })

  /* Scenario P6. */
  it("more than five messages a minute are dropped, with one warning", async () => {
    const r = await collecting()
    for (let i = 0; i < FeedbackRules.maxPerMinute + 2; i++) {
      r.client.sendFeedback(`message ${i}`)
      r.clock.advance(5_000)
    }
    await sendNow(r.client)
    expect(r.transport.events().filter(isMessage)).toHaveLength(FeedbackRules.maxPerMinute)
    expect(r.log.warnings.filter((w) => w.includes("in a minute"))).toHaveLength(1)

    r.clock.advance(60_000)
    r.client.sendFeedback("next minute")
    await sendNow(r.client)
    expect(r.transport.events().filter(isMessage)).toHaveLength(FeedbackRules.maxPerMinute + 1)
  })

  /* Scenario P7. */
  it.each(["before the answer", "after a no", "after an opt-out"])("without consent (%s) a message goes alone and nothing is stored", async (how) => {
    const r = rig({ mode: "full" })
    if (how === "after a no") {
      r.client.setConsent(true)
      r.client.setConsent(false)
    } else if (how === "after an opt-out") {
      r.client.setConsent(true)
      r.client.setOptOut(true)
    }
    const storedBefore = [...r.store.values.keys()].sort()
    r.client.addLogLine("a log line")
    r.client.sendFeedback("Crashes on start", "bug", { level: 2 })
    await r.client.tick()

    expect(r.transport.requests, "sent at once").toHaveLength(1)
    const events = r.transport.events()
    expect(events, "nothing else is collected because of it").toHaveLength(1)
    const message = events[0]!
    expect(message.text).toBe("Crashes on start")
    expect(message.props).toEqual({ level: 2, category: "bug" })
    for (const field of ["install_id", "anon_id", "session_id", "seq", "session_num", "app_version", "platform",
      "engine", "engine_version", "log"]) {
      expect(message[field], field).toBeUndefined()
    }
    expect([...r.store.values.keys()].sort(), "nothing stored because of it").toEqual(storedBefore)
  })

  /* Scenario P7: the answer to a message sent without consent stores nothing, its data epoch included. */
  it.each(["before the answer", "after a no", "after an opt-out"])("without consent (%s) the answer's data epoch is not stored", async (how) => {
    const r = rig({ mode: "full" })
    r.transport.fallback = ACCEPTED
    if (how === "after a no") {
      r.client.setConsent(true)
      r.client.setConsent(false)
    } else if (how === "after an opt-out") {
      r.client.setConsent(true)
      r.client.setOptOut(true)
    }
    const before = JSON.stringify([...r.store.values.entries()].sort())
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()

    expect(r.transport.requests).toHaveLength(1)
    expect(JSON.stringify([...r.store.values.entries()].sort())).toBe(before)
  })

  /* Scenario P7: a batch answered after a "no" leaves no data epoch behind. */
  it("a batch answered after a no leaves no data epoch", async () => {
    const r = rig({ mode: "full" })
    r.transport.fallback = ACCEPTED
    r.client.setConsent(true)
    r.transport.hold = true
    const sending = sendNow(r.client)
    r.client.setConsent(false)
    r.transport.release()
    await sending

    expect([...r.store.values.values()].join()).not.toContain("1765000000000")
  })

  /* Scenario P10: the page closes while the first message waits for its answer. */
  it("without consent a closing page hands the waiting messages to a beacon, not the one on the wire", async () => {
    const r = rig({ mode: "full" })
    const beacons = withBeacon(r.transport)
    r.transport.hold = true
    r.client.sendFeedback("First")
    const first = r.client.tick()
    r.client.sendFeedback("Second")
    r.client.sendFeedback("Third")
    const before = JSON.stringify([...r.store.values.entries()].sort())
    r.client.quit()
    r.transport.release()
    await first

    expect(beacons.map((body) => (body.events as Record<string, unknown>[]).map((e) => e.text))).toEqual([["Second", "Third"]])
    expect(r.transport.events().map((e) => e.text), "the first went on its own request").toEqual(["First"])
    expect(JSON.stringify([...r.store.values.entries()].sort()), "nothing stored").toBe(before)
  })

  /* Scenario P10: a message that does not fit is skipped, the ones after it still go. */
  it("a waiting message too large for the beacon does not keep a shorter one behind it", async () => {
    const r = rig({ mode: "full" })
    const beacons = withBeacon(r.transport)
    r.transport.beaconRoom = () => 2000
    r.transport.hold = true
    r.client.sendFeedback("First")
    const first = r.client.tick()
    r.client.sendFeedback("x".repeat(3000))
    r.client.sendFeedback("Short")
    r.client.quit()
    r.transport.release()
    await first

    expect(beacons.map((body) => (body.events as Record<string, unknown>[]).map((e) => e.text))).toEqual([["Short"]])
  })

  /* Scenario P10: a backoff holds for the beacon too, so closing the page never skips a 429. */
  it("a closing page hands no waiting message to a beacon during a backoff", async () => {
    const r = rig({ mode: "full" })
    const beacons = withBeacon(r.transport)
    r.transport.answers = [{ status: 429, retryAfterMs: 60_000 }]
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()
    r.client.quit()

    expect(beacons).toEqual([])
  })

  /* Scenario P10: a message held before a yes goes before the queue, which gets the room left. */
  it("a closing page hands a message held before a yes to a beacon before the queue", async () => {
    const r = rig({ mode: "full" })
    const beacons = withBeacon(r.transport)
    r.online.value = false
    r.client.sendFeedback("Written before the yes")
    r.client.setConsent(true)
    r.online.value = true
    r.client.quit()

    const texts = beacons.map((body) => (body.events as Record<string, unknown>[]).map((e) => e.text ?? e.name))
    expect(texts[0]).toEqual(["Written before the yes"])
    expect(texts[1]).toContain("session_end")
  })

  /* Scenario P10: a hidden tab sends a waiting message now, not at its slowed timer. */
  it("without consent hiding the tab sends a waiting message", async () => {
    const r = rig({ mode: "full" })
    r.transport.answers = [{ status: 0 }]
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()
    r.clock.advance(3_600_000)

    await r.client.onPause(true)
    expect(r.transport.requests).toHaveLength(2)
  })

  /* Scenario P7: the player attaches the details. */
  it("without consent attached details add the version, platform, engine and log", async () => {
    const r = rig({ mode: "full", engine: "phaser", engineVersion: "3.90" })
    r.client.addLogLine("a log line")
    r.client.sendFeedback("Crashes on start", null, null, true)
    await r.client.tick()

    const message = r.transport.events()[0]!
    expect(message.app_version).toBe("1.0.0")
    expect(message.platform).toBe("web")
    expect(message.engine).toBe("phaser")
    expect(message.engine_version).toBe("3.90")
    expect(message.log).toBe("a log line")
    expect(message.install_id ?? message.session_id).toBeUndefined()
  })

  /* Scenario P7: a failed send is retried while the page lives. */
  it("without consent a failed send is retried", async () => {
    const r = rig({ mode: "full" })
    r.transport.answers = [{ status: 0 }]
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()

    r.clock.advance(3_600_000)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(2)
    const [first, second] = r.transport.events()
    expect(second!.event_id).toBe(first!.event_id)

    r.clock.advance(3_600_000)
    await r.client.tick()
    expect(r.transport.requests, "sent once it was taken").toHaveLength(2)
    expect(r.store.batches(), "never stored").toEqual([])
  })

  /* Scenario P8. */
  it.each([["full", "install_id"], ["anonymous", "anon_id"]] as const)("in %s mode a message carries the player and the session", async (mode, id) => {
    const r = await collecting(mode)
    r.client.sendFeedback("Nice game", "other")
    await r.client.tick()

    const start = r.transport.events().find((e) => e.name === "session_start")!
    const message = lastMessage(r)
    expect(message[id]).toBe(start[id])
    expect(message.session_id).toBe(start.session_id)
    expect(message.app_version).toBe("1.0.0")
  })

  /* Scenario P9. */
  it("a message takes the session's next number", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    r.client.sendFeedback("First")
    r.client.track("after")
    await sendNow(r.client)

    const events = r.transport.events()
    expect(events.map((e) => e.name)).toEqual(["session_start", "first_launch", "feedback", "after"])
    expect(events.map((e) => e.seq)).toEqual([0, 1, 2, 3])
  })

  /* Scenario P7: a message the server refuses (4xx) or finds too large (413) is dropped, not tried for ever. */
  it.each([[400, "rejected"], [413, "larger than the server accepts"]] as const)("without consent a message answered %i is dropped", async (status, warning) => {
    const r = rig({ mode: "full" })
    r.transport.answers = [{ status }]
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()

    r.clock.advance(3_600_000)
    await r.client.tick()
    expect(r.transport.requests, "not sent again").toHaveLength(1)
    expect(r.log.warnings.some((w) => w.includes(warning))).toBe(true)
  })

  /* Scenario P7: an unknown key stops sending, and the held message is not dropped for it. */
  it("without consent an unknown key stops sending and keeps the message", async () => {
    const r = rig({ mode: "full" })
    r.transport.answers = [{ status: 401 }]
    r.client.sendFeedback("Crashes on start")
    await r.client.tick()

    r.clock.advance(3_600_000)
    await r.client.tick()
    expect(r.transport.requests).toHaveLength(1)
    expect(r.client.status().sending.stopped).toBe(true)
    expect(r.log.warnings.some((w) => w.includes("dropped"))).toBe(false)
  })

  /* Scenario P7: memory is capped, the oldest message goes first. */
  it("without consent more than fifty waiting messages drop the oldest", async () => {
    const r = rig({ mode: "full" })
    r.online.value = false
    for (let i = 0; i <= Dispatcher.maxHeld; i++) {
      r.client.sendFeedback(`message ${i}`)
      r.clock.advance(15_000)
    }
    expect(r.log.warnings.filter((w) => w.includes("oldest was dropped"))).toHaveLength(1)

    r.online.value = true
    /* One held message a request, one request a tick. */
    for (let i = 0; i < Dispatcher.maxHeld + 5; i++) await r.client.tick()
    const texts = r.transport.events().map((e) => e.text)
    expect(texts).toHaveLength(Dispatcher.maxHeld)
    expect(texts[0]).toBe("message 1")
    expect(texts.at(-1)).toBe(`message ${Dispatcher.maxHeld}`)
  })

  /* Scenario P7: a message held before a yes goes first and alone, the yes's session right after it. */
  it("a message held before a yes goes alone before the queue", async () => {
    const r = rig({ mode: "full" })
    r.online.value = false
    r.client.sendFeedback("Written before the yes")
    r.client.setConsent(true)
    r.online.value = true
    await r.client.tick()
    await r.client.tick()

    const [held, queued] = r.transport.requests.map((request) => request.body.events as Record<string, unknown>[])
    expect(held!.map((e) => e.text)).toEqual(["Written before the yes"])
    expect(held![0]!.install_id ?? held![0]!.session_id, "sent as it was written: without consent").toBeUndefined()
    expect(queued!.map((e) => e.name), "not left for the interval").toContain("session_start")
  })

  /* Scenario P7: a "no" or an opt-out clears the queue, not a message the player asked to send. */
  it.each(["a no", "an opt-out"])("a held message outlives a later %s", async (how) => {
    const r = rig({ mode: "full" })
    r.online.value = false
    r.client.sendFeedback("Written before the answer")
    r.client.setConsent(true)
    if (how === "a no") r.client.setConsent(false)
    else r.client.setOptOut(true)

    r.online.value = true
    await r.client.tick()
    expect(r.transport.events().map((e) => e.text)).toEqual(["Written before the answer"])
  })

  /* Scenario P4: the category takes one of the 30 places, and properties must be an object. */
  it("thirty properties fit without a category but not beside one, and properties that are not an object are left out", async () => {
    const r = await collecting()
    const full = Object.fromEntries(Array.from({ length: EventRules.maxProps }, (_, i) => [`p${i}`, i]))
    r.client.sendFeedback("Without a category", null, full)
    r.client.sendFeedback("With a category", "bug", full)
    r.client.sendFeedback("A list", "other", [1, 2])
    await r.client.tick()

    const [without, withCategory, list] = r.transport.events().filter(isMessage)
    expect(Object.keys(without!.props as object)).toHaveLength(EventRules.maxProps)
    expect(withCategory!.props).toEqual({ category: "bug" })
    expect(list!.props).toEqual({ category: "other" })
    expect(r.log.warnings.some((w) => w.includes("beside its category"))).toBe(true)
    expect(r.log.warnings.some((w) => w.includes("not an object"))).toBe(true)
  })

  /* Scenario P6: a clock set back does not keep the limit closed. */
  it("a clock set back forgets the messages after it", async () => {
    const r = await collecting()
    for (let i = 0; i < FeedbackRules.maxPerMinute; i++) r.client.sendFeedback(`message ${i}`)
    r.clock.advance(-3_600_000)
    r.client.sendFeedback("after the clock moved back")
    await sendNow(r.client)
    expect(r.transport.events().filter(isMessage)).toHaveLength(FeedbackRules.maxPerMinute + 1)
    expect(r.log.warnings.some((w) => w.includes("in a minute"))).toBe(false)
  })

  /* Scenario P1: the queue's size cap never drops a message. */
  it("a full queue keeps a message", () => {
    expect(EventQueue.isEssential(FeedbackRules.eventName)).toBe(true)
    const store = new FakeStore()
    const q = new EventQueue(store, "hintdot.k.", new FakeClock(), new TestLog(), seeded(), 1500)
    const line = (name: string, pad: string) => JSON.stringify({ name, pad })
    q.append(line("feedback", ""))
    q.append(line("old", "x".repeat(600)))
    q.persist()
    q.append(line("newer", "y".repeat(600)))
    q.persist()
    q.append(line("newest", "z".repeat(600)))
    q.persist()
    expect(store.queued().map((e) => e.name)).toEqual(["feedback", "newer", "newest"])
  })

  it("a tracked feedback event carries no text, so the server keeps it in the reports", async () => {
    const r = await collecting()
    r.client.track(FeedbackRules.eventName)
    await sendNow(r.client)
    expect(lastMessage(r).text).toBeUndefined()
  })

  /*
   * Scenario P5: every absolute path is cut to its file name, wherever it is mounted. A URL keeps its address
   * without the query and fragment, a file URL is cut as a path. Relative paths, dates and ratios stay. The same
   * table is in the C# and Flutter SDKs.
   */
  it.each([
    ["/media/alice/backup/game/save.dat", "save.dat"],
    ["/run/media/alice/SD/game/save.dat", "save.dat"],
    ["/root/game/save.dat", "save.dat"],
    ["/opt/games/alice/save.dat", "save.dat"],
    ["/storage/emulated/0/Android/data/com.game/files/save.dat", "save.dat"],
    ["/data/user/0/com.game/files/save.dat", "save.dat"],
    ["/var/mobile/Containers/Data/Application/A1B2/Documents/save.dat", "save.dat"],
    ["save to /Users/jane/Library/save.json", "save to save.json"],
    ["open '/mnt/data/alice/save.dat'", "open 'save.dat'"],
    ["at foo (/home/alice/game/main.js:12:5)", "at foo (main.js:12:5)"],
    ["loaded C:\\Users\\Jane Doe\\Games\\a b\\Game.dll now", "loaded Game.dll now"],
    ["D:/Games/alice/save.dat failed", "save.dat failed"],
    ["\\\\nas\\alice\\game\\save.dat", "save.dat"],
    ["loaded https://cdn.example.com/assets/level1.json ok", "loaded https://cdn.example.com/assets/level1.json ok"],
    ["GET http://localhost:8080/api/v1/events failed", "GET http://localhost:8080/api/v1/events failed"],
    ["url(https://x.com/a/b.png)", "url(https://x.com/a/b.png)"],
    ["https://api.example.com/v1/save?token=abc123#top done", "https://api.example.com/v1/save done"],
    ["file:///home/alice/game/index.html", "index.html"],
    ["file:///C:/Users/alice/game/index.html?x=1", "index.html"],
    ["GET /api/v1/events 404", "GET events 404"],
    ["relative assets/levels/1.json and ../levels/2.json", "relative assets/levels/1.json and ../levels/2.json"],
    ["date 12/18/2026, ratio 1/2, and/or", "date 12/18/2026, ratio 1/2, and/or"],
    ["the root / and /tmp alone, //comment", "the root / and /tmp alone, //comment"],
    ["no path here: 12:30", "no path here: 12:30"],
    ["https://[::1]:5173/api?token=demo", "https://[::1]:5173/api"],
    ["https://example.com/api?filter[]=a&token=demo", "https://example.com/api"],
    ["url(https://x.test/a?token=demo),next()", "url(https://x.test/a),next()"],
    ["https://x.test/a?filter=)&token=demo", "https://x.test/a"],
    ["https://x.test/a?filter=]&token=demo", "https://x.test/a"],
    ["(see https://x.com/a?token=1)", "(see https://x.com/a)"],
    ["open 'https://x.com/a?t=1' now", "open 'https://x.com/a' now"],
    ["https://x.com/a?filter='x'&token=1 done", "https://x.com/a done"],
    ["fetch https://x.com/a?t=1 from /home/alice/x.txt", "fetch https://x.com/a from x.txt"],
    ["copy /home/alice/source.txt to /mnt/backup/dest.txt", "copy source.txt to dest.txt"],
    ["copy C:\\a\\src.txt to D:\\b\\dest.txt", "copy src.txt to dest.txt"],
    ["/mnt/save:alice/slot.dat", "slot.dat"],
    ["/Volumes/Untitled 1/game/save.dat", "save.dat"],
  ])("every absolute path is cut and URLs lose only their query: %s", (line, kept) => {
    expect(scrubPaths(line)).toBe(kept)
  })

  /* Scenario P5: the buffer. */
  it("the log tail keeps the newest lines and the end of a long one", () => {
    const tail = new LogTail()
    tail.add("")
    tail.add("old")
    tail.add(`${"x".repeat(LogTail.maxLength + 10)}end`)
    expect(tail.text()).toHaveLength(LogTail.maxLength)
    expect(tail.text().endsWith("end")).toBe(true)
    expect(tail.text()).not.toContain("old")

    tail.add("new")
    expect(tail.text(), "a full line and the next one do not fit together").toBe("new")
    tail.clear()
    expect(tail.text()).toBe("")
  })
})
