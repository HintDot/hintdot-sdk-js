import { describe, expect, it } from "vitest"
import type { SendLock } from "../../src/core/dispatcher"
import { SESSION_TIMEOUT_MS } from "../../src/core/session"
import { rig, sendNow, withBeacon } from "./fakes"

describe("tabs of one game", () => {
  /* Scenario T1. */
  it("two tabs play their own sessions, and a tab still open is never recovered", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const other = r.reopen({}, "tab-b")
    other.recover(new Set(["tab-b", r.host.tabId]))
    await sendNow(other)

    const starts = r.transport.events().filter((e) => e.name === "session_start")
    expect(new Set(starts.map((e) => e.session_id)).size).toBe(2)
    expect(r.transport.names()).not.toContain("session_end")
  })

  /* Scenario T2. */
  it("a session a closed tab left is ended as recovered at its last activity", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const savedAt = r.clock.time
    r.clock.advance(60_000)
    const next = r.reopen({}, "tab-b")
    next.recover(new Set(["tab-b"]))
    await sendNow(next)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ reason: "recovered", cause: "unknown", duration_ms: 20_000 })
    expect(Date.parse(end.client_timestamp as string)).toBe(savedAt)
    next.recover(new Set(["tab-b"]))
    await sendNow(next)
    expect(r.transport.names().filter((n) => n === "session_end"), "recovered once").toHaveLength(1)
  })

  /* Scenario T2, S4. */
  it("a recovered session keeps its own number and install id, not the next page's", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    r.clock.advance(20_000)
    await sendNow(r.client)
    const next = r.reopen({}, "tab-b")
    /* The next page starts its session before its locks answer which tabs are gone. */
    await Promise.resolve()
    next.recover(new Set(["tab-b"]))
    await sendNow(next)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    const starts = r.transport.events().filter((e) => e.name === "session_start")
    expect(end.props).toMatchObject({ reason: "recovered" })
    expect(starts.map((e) => e.session_num)).toEqual([1, 2])
    expect(end.session_num, "the recovered session was session 1").toBe(1)
    expect(end.session_id).toBe(starts[0]!.session_id)
    expect(end.install_id).toBe(starts[0]!.install_id)
  })

  /* Scenario T2. */
  it("a session saved without its owner, by an older version, is recovered under the current install", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendNow(r.client)
    const prefix = r.client.stateKeys[0]!.slice(0, -"state".length)
    r.store.values.set(`${prefix}session.tab-old`, JSON.stringify({ id: "01a25aac-be00-7000-8000-000000000001",
      startedAt: r.clock.time - 60_000, lastActivity: r.clock.time - 30_000, engagedMs: 30_000, nextSeq: 4 }))
    r.client.recover(new Set([r.host.tabId]))
    await sendNow(r.client)

    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end).toMatchObject({ session_id: "01a25aac-be00-7000-8000-000000000001", session_num: 1 })
    expect(end.install_id).toBe(r.transport.events()[0]!.install_id)
  })

  /* Scenario T8. */
  it("a tab closed while visible hands its session_end to the beacon, also while the send started on hiding waits", async () => {
    const r = rig()
    const beacons = withBeacon(r.transport)
    await sendNow(r.client)
    r.clock.advance(20_000)
    r.transport.hold = true
    /* Closing a visible tab: the browser hides it, then the page goes. */
    void r.client.onPause(true)
    r.client.quit()

    const handed = beacons.flatMap((body) => body.events as Record<string, unknown>[])
    expect(handed.map((e) => e.name)).toContain("session_end")
    expect(handed.find((e) => e.name === "session_end")!.props).toMatchObject({ reason: "quit" })
    r.transport.release()
  })

  /* Scenario T8. */
  it("the beacon carries the newest events within the browser's 64 KB, the session's end among them", async () => {
    const r = rig({ reportLevel: "logs" })
    const beacons = withBeacon(r.transport)
    r.online.value = false
    /* A backlog of large errors: 100 of them hold about 400 KB. */
    for (let i = 0; i < 100; i++) {
      const frames = Array.from({ length: 40 }, (_, j) => `    at f${j} (https://game.example.test/scripts/level-${i}/enemy-ai.js:${j + 1}:1)`)
      r.client.reportError(`Error${String.fromCharCode(65 + (i % 26))}${i}`, `bad ${i}`, [`Error: bad ${i}`, ...frames].join("\n"))
    }
    r.online.value = true
    r.client.quit()

    expect(beacons).toHaveLength(1)
    expect(new TextEncoder().encode(JSON.stringify(beacons[0])).length).toBeLessThanOrEqual(60 * 1024)
    const names = (beacons[0]!.events as Record<string, unknown>[]).map((e) => e.name)
    expect(names.at(-1)).toBe("session_end")
    expect(names.length, "as many as fit, not only the end").toBeGreaterThan(5)
  })

  /* Scenario T8. */
  it("a beacon the browser refuses is handed again smaller, with the session's end", async () => {
    const r = rig()
    const sizes: number[] = []
    r.transport.beacon = (_url: string, body: string) => {
      sizes.push(body.length)
      return sizes.length > 1
    }
    for (let i = 0; i < 50; i++) r.client.track("tile_placed", { note: "x".repeat(200) })
    r.client.quit()

    expect(sizes).toHaveLength(2)
    expect(sizes[1]).toBeLessThan(sizes[0]!)
  })

  /* Scenario N16. */
  it.each(["offline", "backoff", "stopped"])("a page closed %s hands nothing and starts no request", async (why) => {
    const r = rig()
    const beacons = withBeacon(r.transport)
    if (why === "offline") {
      r.online.value = false
    } else {
      r.transport.answers = [{ status: why === "backoff" ? 503 : 401 }]
      await sendNow(r.client)
    }
    const requests = r.transport.requests.length
    r.client.track("last_move")
    r.client.quit()
    await Promise.resolve()

    expect(beacons).toEqual([])
    expect(r.transport.requests).toHaveLength(requests)
    expect(r.store.queued().map((e) => e.name)).toEqual(expect.arrayContaining(["last_move", "session_end"]))
  })

  /* Scenario T8. */
  it("when the browser refuses every beacon no request starts, one the page would not outlive", async () => {
    const r = rig()
    const beacons = withBeacon(r.transport, false)
    await sendNow(r.client)
    const requests = r.transport.requests.length
    r.client.track("last_move")
    r.client.quit()
    await Promise.resolve()

    expect(beacons, "three tries, each smaller").toHaveLength(3)
    expect(r.transport.requests).toHaveLength(requests)
    const next = r.reopen({}, "tab-b")
    await sendNow(next)
    expect(r.transport.names()).toEqual(expect.arrayContaining(["last_move", "session_end"]))
  })

  /* Scenario T8. */
  for (const [what, beacon] of [["without a beacon", null], ["with a beacon the browser refuses", false]] as const) {
    it(`a tab closed while visible ${what} starts no second request, and the next load sends its session_end`, async () => {
      const r = rig()
      if (beacon !== null) withBeacon(r.transport, beacon)
      await sendNow(r.client)
      r.clock.advance(20_000)
      r.transport.hold = true
      const hiding = r.client.onPause(true)
      r.client.quit()
      await Promise.resolve()
      expect(r.transport.requests, "only the request started on hiding").toHaveLength(2)
      r.transport.release()
      await hiding
      expect(r.transport.names()).not.toContain("session_end")

      r.transport.hold = false
      const next = r.reopen({}, "tab-b")
      await sendNow(next)
      const end = r.transport.events().find((e) => e.name === "session_end")!
      expect(end.props).toMatchObject({ reason: "quit" })
      expect(r.transport.names().filter((n) => n === "session_end"), "once").toHaveLength(1)
    })
  }

  /* Scenario T3. */
  it("without Web Locks a left session is recovered only once it has been quiet for the session timeout", async () => {
    const r = rig()
    r.clock.advance(20_000)
    await r.client.tick()
    const next = r.reopen({}, "tab-b")
    next.recover(null)
    await sendNow(next)
    expect(r.transport.names()).not.toContain("session_end")

    r.clock.advance(SESSION_TIMEOUT_MS)
    const third = r.reopen({}, "tab-c")
    third.recover(null)
    await sendNow(third)
    expect(r.transport.events().filter((e) => e.name === "session_end").map((e) => (e.props as { reason: string }).reason))
      .toContain("recovered")
  })

  /* Scenario T4. */
  it("a no in one tab stops the other at once", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    const other = r.reopen({}, "tab-b")
    other.setConsent(false)
    r.client.syncState()
    r.client.track("after_no")
    await sendNow(r.client)

    expect(r.transport.requests).toEqual([])
    expect(r.client.consent).toBe("denied")
  })

  /* Scenario T4. */
  it("a no in one tab holds when the other writes its state before it hears of the no", async () => {
    const r = rig({ mode: "full" })
    r.client.setConsent(true)
    await sendNow(r.client)
    const other = r.reopen({}, "tab-b")
    await sendNow(other)
    other.setConsent(false)
    /* This tab saves its open session before the storage event of the no reaches it. */
    r.clock.advance(60_000)
    await r.client.tick()
    r.client.syncState()
    /* The storage event of that save reaches the tab that said no. */
    other.syncState()
    const sentBefore = r.transport.events().length
    r.client.track("after_no")
    other.track("after_no")
    await sendNow(r.client)
    await sendNow(other)

    expect(r.transport.events().slice(sentBefore), "nothing after the no").toEqual([])
    expect(r.client.consent).toBe("denied")
    expect(other.consent).toBe("denied")
    expect(r.reopen().consent, "the next load keeps the no").toBe("denied")
    expect([...r.store.values.values()].join("\n"), "the install id is gone").not.toMatch(/"installId":"/)
  })

  /* Scenario T4. */
  it("an opt-out in one tab holds when the other writes its state before it hears of it", async () => {
    const r = rig()
    r.client.track("level_start", { level: "1" })
    await sendNow(r.client)
    const other = r.reopen({}, "tab-b")
    await sendNow(other)
    other.setOptOut(true)
    r.clock.advance(60_000)
    await r.client.tick()
    r.client.syncState()
    other.syncState()
    const sentBefore = r.transport.events().length
    r.client.track("after_opt_out")
    other.track("after_opt_out")
    await sendNow(r.client)
    await sendNow(other)

    expect(r.transport.events().slice(sentBefore), "nothing after the opt-out").toEqual([])
    expect(r.client.optedOut && other.optedOut).toBe(true)
    expect(r.reopen().optedOut, "the next load keeps the opt-out").toBe(true)
    const stored = [...r.store.values.values()].join("\n")
    expect(stored, "the anonymous id and the level counts are gone").not.toMatch(/"anonId":"|"levels":\{"/)
  })

  /* Scenario T4. */
  it("an answer in one tab is not undone by another tab's write of its state", async () => {
    const r = rig()
    const other = r.reopen({}, "tab-b")
    other.setConsent(true)
    r.clock.advance(60_000)
    await r.client.tick()
    expect(r.reopen().consent).toBe("granted")
  })

  /* Scenario T4. */
  it("a state stored before the answers had their own key keeps the answer, also after the next write", async () => {
    const r = rig({ mode: "full" }, { start: false })
    const prefix = r.client.stateKeys[0]!.slice(0, -"state".length)
    r.store.values.set(`${prefix}state`, JSON.stringify({ consent: "granted", installId: "01a25aac-be00-700e-ad35-1b475926d80b", sessionCount: 3 }))
    r.client.start()
    await sendNow(r.client)
    r.client.quit()
    const next = r.reopen()
    await sendNow(next)

    expect(next.consent).toBe("granted")
    const ids = new Set(r.transport.events().map((e) => e.install_id))
    expect([...ids]).toEqual(["01a25aac-be00-700e-ad35-1b475926d80b"])
  })

  /* Scenario T5. */
  it("a yes in one tab starts a session in the other too, under the same install id", async () => {
    const r = rig({ mode: "full" })
    r.client.track("before_the_answer")
    const other = r.reopen({}, "tab-b")
    other.setConsent(true)
    r.client.syncState()
    r.client.track("after_the_answer")
    await sendNow(r.client)
    await sendNow(other)

    const events = r.transport.events()
    const installIds = new Set(events.map((e) => e.install_id))
    expect(installIds.size).toBe(1)
    expect(events.map((e) => e.name)).not.toContain("before_the_answer")
    expect(events.map((e) => e.name)).toContain("after_the_answer")
    expect(new Set(events.filter((e) => e.name === "session_start").map((e) => e.session_id)).size, "a session per tab").toBe(2)
    expect(events.filter((e) => e.name === "first_launch"), "one first_launch for the install").toHaveLength(1)
  })

  /* Scenario T5: a tab hidden before the answer starts its session hidden. */
  it("a yes in another tab leaves a hidden tab's session inactive", async () => {
    const r = rig({ mode: "full" })
    await r.client.onPause(true)
    const other = r.reopen({}, "tab-b")
    other.setConsent(true)
    r.client.syncState()
    r.clock.advance(31_000)
    await r.client.tick()
    r.client.quit()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await sendNow(other)

    const events = r.transport.events()
    const otherSession = events.find((e) => e.name === "first_launch")!.session_id
    const own = events.filter((e) => e.session_id !== otherSession)
    expect(own.map((e) => e.name), "the hidden tab's own session").toEqual(["session_start", "session_end"])
    expect((own[1]!.props as { engaged_ms: number }).engaged_ms, "hidden the whole time").toBe(0)
  })

  /* Scenario T6. */
  it("one tab sends at a time: a tab that finds the lock taken skips its attempt", async () => {
    let taken = false
    const lock: SendLock = async (send) => {
      if (taken) return false
      taken = true
      try {
        await send()
      } finally {
        taken = false
      }
      return true
    }
    const r = rig({}, { lock })
    r.transport.hold = true
    const sending = sendNow(r.client)
    const other = r.reopen({}, "tab-b")
    await sendNow(other)
    expect(r.transport.requests, "the other tab skipped its attempt").toHaveLength(1)
    r.transport.release()
    await sending
    r.transport.hold = false
    await sendNow(other)
    expect(r.transport.requests).toHaveLength(2)
  })
})
