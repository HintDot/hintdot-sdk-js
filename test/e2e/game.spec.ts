import { expect, test, type Frame, type Page } from "@playwright/test"

/*
 * The canvas example as a portal shows it: the page on 127.0.0.1, the game in an iframe on localhost, another
 * site, as itch.io shows a game from itch.zone. The stub server keeps what the SDK sends.
 *
 * Each test plays with its own API key and reads only the events sent with it. The server is shared: run
 * locally, a second Playwright run reuses it, and a page the previous test left may still send as the browser
 * closes it (keepalive). With one key and a reset before each test, those events counted for the test that was
 * running (a second install id, events "before the yes"), and another run's reset wiped its events.
 */

const SERVER = "http://127.0.0.1:4100"
let key = ""

function gameUrl(): string {
  /* ?ask: the game asks for consent, as a real one does, instead of giving it at once. */
  return `http://localhost:4101/examples/canvas/index.html?key=${key}&endpoint=http://127.0.0.1:4100&ask`
}

type Received = { name: string; event_id: string; session_id: string; install_id?: string; props: Record<string, unknown>; frames?: { in_app: boolean; file: string }[]; _sdk: string }

async function received(page: Page): Promise<Received[]> {
  return (await page.request.get(`${SERVER}/__events?key=${key}`)).json() as Promise<Received[]>
}

async function waitFor(page: Page, check: (events: Received[]) => boolean): Promise<Received[]> {
  let events: Received[] = []
  await expect.poll(async () => check(events = await received(page)), { timeout: 15_000 }).toBe(true)
  return events
}

async function openGame(page: Page): Promise<Frame> {
  await page.goto(`${SERVER}/test/e2e/portal.html?game=${encodeURIComponent(gameUrl())}`)
  const element = await page.waitForSelector("#game")
  const frame = (await element.contentFrame())!
  await frame.waitForSelector("#consent", { state: "attached" })
  return frame
}

test.beforeEach(() => {
  key = `hd_e2e_${crypto.randomUUID().replaceAll("-", "")}`
})

/* Scenario C1, T7. */
test("a game in another site's iframe sends nothing before the yes, then its session, levels and first_launch", async ({ page }) => {
  const game = await openGame(page)
  await page.waitForTimeout(2500)
  expect(await received(page), "nothing before the answer").toEqual([])

  await game.click("#yes")
  await game.click("#restart")
  const events = await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  const names = events.map((e) => e.name)
  expect(names).toEqual(expect.arrayContaining(["session_start", "level_start", "first_launch"]))
  expect(new Set(events.map((e) => e.install_id)).size).toBe(1)
  expect(events[0]!._sdk).toMatch(/^js\//)
})

/* Scenario C1: the id is kept in the iframe's storage across a reload. */
test("a reload keeps the install id", async ({ page }) => {
  let game = await openGame(page)
  await game.click("#yes")
  const first = await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  await page.reload()
  game = (await (await page.waitForSelector("#game")).contentFrame())!
  await game.waitForSelector("#consent", { state: "attached" })
  expect(await game.isHidden("#consent"), "the answer is kept").toBe(true)
  const events = await waitFor(page, (e) => e.filter((x) => x.name === "session_start").length >= 2)
  const ids = new Set(events.map((e) => e.install_id))
  expect(ids).toEqual(new Set([first[0]!.install_id]))
})

/* Scenario E1. */
test("an uncaught error goes with its frames, the game's own script in-app", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await game.click("#boom")
  const events = await waitFor(page, (e) => e.some((x) => x.name === "error"))
  const error = events.find((e) => e.name === "error")!
  expect(error.props.type).toBe("TypeError")
  expect(error.frames?.some((f) => f.in_app && f.file === "index.html")).toBe(true)
})

/* Scenario A3. */
test("leaving the page sends the session's end at once", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  await page.goto(`${SERVER}/test/e2e/portal.html`)
  await waitFor(page, (e) => e.some((x) => x.name === "session_end" && x.props.reason === "quit"))
})

/*
 * Scenario A3, T2. A closed tab's session ends at once (quit) or, where the browser gave the page no time, with
 * the next visit (recovered at its last activity). Not in Playwright's WebKit: a page closed there runs no
 * pagehide handler and keeps holding its Web Lock, so the next visit rightly takes its session for a live one
 * (seen 2026-12-13). Leaving by navigation is tested above in every engine.
 */
/*
 * Scenario T8. A real browser hides a visible tab before the page goes; Playwright's close does not, so the
 * game's frame is told it was hidden first. The send that starts then is still waiting when the page goes.
 */
test("a visible tab closed sends its session_end as the page goes", async ({ page, context, browserName }) => {
  test.skip(browserName === "webkit", "Playwright's WebKit keeps a closed page alive")
  const game = await openGame(page)
  await game.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  const next = await context.newPage()
  await game.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await page.close({ runBeforeUnload: true })
  await waitFor(next, (e) => e.some((x) => x.name === "session_end" && x.props.reason === "quit"))
})

test("closing the tab ends its session, at the latest with the next visit", async ({ page, context, browserName }) => {
  test.skip(browserName === "webkit", "Playwright's WebKit keeps a closed page alive")
  const game = await openGame(page)
  await game.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  const next = await context.newPage()
  await page.close({ runBeforeUnload: true })
  await next.waitForTimeout(1000)
  const ended = (events: Received[]) => events.some((e) => e.name === "session_end"
    && (e.props.reason === "quit" || e.props.reason === "recovered"))
  if (!ended(await received(next))) await openGame(next)
  await waitFor(next, ended)
})

/* Scenario N4, N14. */
test("events made offline go when the network is back", async ({ page, context }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  await context.setOffline(true)
  await game.click("#restart")
  await page.waitForTimeout(3000)
  await context.setOffline(false)
  await waitFor(page, (e) => e.filter((x) => x.name === "level_start").length >= 2)
})

/* Scenario T4: the answer's own key and the storage event in a real browser. */
test("a no in one tab stops the other, and a reload keeps it", async ({ page, context }) => {
  const first = await openGame(page)
  await first.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  const second = await context.newPage()
  const other = await openGame(second)
  await other.click("#restart")
  await waitFor(page, (e) => new Set(e.filter((x) => x.name === "session_start").map((x) => x.session_id)).size >= 2)
  await other.evaluate(() => (window as unknown as { HintDot: { setConsent(granted: boolean): void } }).HintDot.setConsent(false))
  await expect.poll(() => first.evaluate(() => (window as unknown as { HintDot: { consent: string } }).HintDot.consent)).toBe("denied")
  const before = (await received(page)).length

  await first.click("#restart")
  await first.click("#restart")
  await page.reload()
  const again = await page.waitForSelector("#game").then((element) => element.contentFrame())
  await again!.waitForSelector("#consent", { state: "attached" })
  expect(await again!.evaluate(() => (window as unknown as { HintDot: { consent: string } }).HintDot.consent)).toBe("denied")
  await page.waitForTimeout(2500)
  expect((await received(page)).slice(before), "nothing after the no").toEqual([])
})

/* Scenario T1, T6. */
test("two tabs play two sessions, and no event arrives twice", async ({ page, context }) => {
  const first = await openGame(page)
  await first.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  const second = await context.newPage()
  const other = await openGame(second)
  await other.click("#restart")
  const events = await waitFor(page, (e) => new Set(e.filter((x) => x.name === "session_start").map((x) => x.session_id)).size >= 2
    && e.filter((x) => x.name === "level_start").length >= 3)
  const ids = events.map((e) => e.event_id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(events.some((e) => e.name === "session_end"), "neither live session was ended").toBe(false)
})

type Shot = { eventId: string; key: string; type: string; size: number; head: number[] }

async function screenshots(page: Page): Promise<Shot[]> {
  return (await page.request.get(`${SERVER}/__screenshots?key=${key}`)).json() as Promise<Shot[]>
}

/* Opens the game's feedback form with the button and types the message. */
async function report(game: Frame, text: string): Promise<void> {
  await game.click("#report")
  await game.waitForSelector(".hdf-shot canvas")
  await game.fill(".hdf-form textarea", text)
}

/* Drags the mouse over the markup editor's picture, between two points given as shares of its size. */
async function drag(page: Page, game: Frame, from: [number, number], to: [number, number]): Promise<void> {
  const box = (await (await game.waitForSelector(".hdf-editor canvas")).boundingBox())!
  await page.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1])
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 8 })
  await page.mouse.up()
}

/* Scenario P11, P13: the browser's own capture of the game's canvas, uploaded after its message. */
test("the game's Report a problem button sends the message, then its screenshot", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  await report(game, "The enemy walked through the wall")
  await game.click(".hdf-form button[type=submit]")

  const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  const message = events.find((e) => e.name === "feedback")!
  expect(message.props).toEqual({ level: 1, category: "bug" })
  await expect.poll(() => screenshots(page), { timeout: 15_000 }).toEqual([
    { eventId: message.event_id, key, type: "image/jpeg", size: expect.any(Number), head: [0xff, 0xd8, 0xff] },
  ])
})

/* Scenario P19, P22: the marks are burned into the picture that is sent. */
test("a pen stroke and a hiding box drawn on the screenshot are in the picture sent", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await report(game, "Look here")
  await game.click("text=Mark up")
  await drag(page, game, [0.2, 0.5], [0.8, 0.5])
  await game.click(".hdf-editor >> text=Hide")
  await drag(page, game, [0.05, 0.7], [0.3, 0.95])
  await game.click(".hdf-editor >> text=Done")
  await game.click(".hdf-form button[type=submit]")

  const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  const id = events.find((e) => e.name === "feedback")!.event_id
  await expect.poll(async () => (await screenshots(page)).length, { timeout: 15_000 }).toBe(1)
  const [stroke, hidden, untouched] = await page.evaluate(async (url) => {
    const bitmap = await createImageBitmap(await (await fetch(url)).blob())
    const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height })
    const context = canvas.getContext("2d")!
    context.drawImage(bitmap, 0, 0)
    const at = (x: number, y: number) => [...context.getImageData(Math.round(bitmap.width * x), Math.round(bitmap.height * y), 1, 1).data]
    return [at(0.5, 0.5), at(0.17, 0.82), at(0.6, 0.85)]
  }, `${SERVER}/__screenshot?id=${id}`)
  expect(stroke![0], "the pen's red").toBeGreaterThan(180)
  expect(stroke![1]).toBeLessThan(120)
  expect(Math.max(...hidden!.slice(0, 3)), "the box's black").toBeLessThan(20)
  expect(untouched![2], "the game's own background around them").toBeGreaterThan(35)
})

/* Scenario P15: with consent a picture the service did not take waits in IndexedDB for the next visit. */
test("a screenshot the service could not take goes with the next visit", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await page.request.post(`${SERVER}/__answer?status=503&kind=screenshot`)
  try {
    await report(game, "Sent while the service was down")
    await game.click(".hdf-form button[type=submit]")
    const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
    const id = events.find((e) => e.name === "feedback")!.event_id
    await page.waitForTimeout(1500)
    expect(await screenshots(page)).toEqual([])

    await page.request.post(`${SERVER}/__answer?status=201&kind=screenshot`)
    await page.reload()
    await expect.poll(async () => (await screenshots(page)).map((s) => s.eventId), { timeout: 15_000 }).toEqual([id])
  } finally {
    await page.request.post(`${SERVER}/__answer?status=201&kind=screenshot`)
  }
})

type Save = { eventId: string; type: string; name: string; savedAt: string; head: number[]; text: string }

async function saves(page: Page): Promise<Save[]> {
  return (await page.request.get(`${SERVER}/__saves?key=${key}`)).json() as Promise<Save[]>
}

/* Scenario P23, P27: the save the game hands over at the press goes gzipped after its message, with its name. */
test("the game's form sends the save the player ticked, after the message", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await report(game, "Stuck in the wall")
  await game.waitForSelector("text=/Attach save \\(\\d+ KB\\)/")
  await game.check(".hdf-form label:has-text('Attach save') input")
  await game.click(".hdf-form button[type=submit]")

  const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  const id = events.find((e) => e.name === "feedback")!.event_id
  await expect.poll(() => saves(page), { timeout: 15_000 }).toEqual([{
    eventId: id, key, type: "application/gzip", name: "canvas-save.json", savedAt: expect.any(String), head: [0x1f, 0x8b],
    text: '{"level":1}',
  }])
})

/* Scenario P23: unticked, the save stays on the device. */
test("the game's form sends no save while its check is off", async ({ page }) => {
  const game = await openGame(page)
  await game.click("#yes")
  await report(game, "No save please")
  await game.waitForSelector("text=/Attach save/")
  await game.click(".hdf-form button[type=submit]")
  await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  await page.waitForTimeout(1500)
  expect(await saves(page)).toEqual([])
})

/* An example's page opened from disk, as a developer double-clicks it, sending to the stub server. */
function fromDisk(example: string): string {
  const file = new URL(`../../examples/${example}/index.html`, import.meta.url).href
  return `${file}?key=${key}&endpoint=http://127.0.0.1:4100`
}

/* The playground opened from disk: the shared form is a plain script, which a file:// page loads. */
test("the playground opened from disk takes a screenshot and sends it with the message", async ({ page }) => {
  await page.goto(fromDisk("playground"))
  await page.click("#init")
  await page.click("#capture")
  await expect(page.locator("#preview canvas")).toBeVisible()
  await page.click("#send")
  const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  const id = events.find((e) => e.name === "feedback")!.event_id
  await expect.poll(async () => (await screenshots(page)).map((s) => s.eventId), { timeout: 15_000 }).toEqual([id])
})

/* The playground's save buttons: captureFeedbackSave gives the size, attachSave sends it with the message. */
test("the playground takes a save and sends it with the message", async ({ page }) => {
  await page.goto(fromDisk("playground"))
  await page.click("#init")
  await page.click("#captureSave")
  await expect(page.locator("#saveSize")).toContainText("bytes after gzip")
  await page.check("#attachSave")
  await page.click("#send")
  const events = await waitFor(page, (e) => e.some((x) => x.name === "feedback"))
  const id = events.find((e) => e.name === "feedback")!.event_id
  await expect.poll(async () => (await saves(page)).map((s) => [s.eventId, s.name]), { timeout: 15_000 }).toEqual([[id, "save.json"]])
})

/* The canvas game opened from disk: its note, consent given at once, and the feedback form from the button. */
test("the canvas game opened from disk shows its note and opens the feedback form", async ({ page }) => {
  await page.goto(fromDisk("canvas"))
  await expect(page.locator("#setup")).toContainText("Sending to http://127.0.0.1:4100")
  await expect(page.locator("#consent"), "a test game gives consent at once").toBeHidden()
  await waitFor(page, (e) => e.some((x) => x.name === "first_launch"))
  await page.click("#report")
  await expect(page.locator(".hdf-shot canvas")).toBeVisible()
})

/* The playground opened with nothing says at the top why nothing will arrive, and with a key where events go. */
test("the playground's note says why nothing will arrive without a key, and where events go with one", async ({ page }) => {
  await page.goto(new URL("../../examples/playground/index.html", import.meta.url).href)
  await expect(page.locator("#setup")).toContainText("No app key: nothing will arrive.")
  await page.fill("#key", "hd_test")
  await expect(page.locator("#setup")).toContainText("Events go to https://api.hintdot.com")
  await page.fill("#endpoint", "http://127.0.0.1:4100")
  await expect(page.locator("#setup")).toContainText("Events go to http://127.0.0.1:4100")
  await expect(page.locator("#setup"), "the instructions stay").toContainText("Setup page of a Game app")
  await expect(page.locator("#setup a")).toHaveAttribute("href", "http://127.0.0.1:4100/__events")
  await page.click("#setup [data-copy='hd_test']")
  await expect(page.locator("#setup [data-copy='hd_test']")).toHaveAttribute("title", "Copied")
  await page.click("#setup [data-copy='http://127.0.0.1:4100']")
  await expect(page.locator("#setup [data-copy='http://127.0.0.1:4100']")).toHaveAttribute("title", "Copied")
})

/* The SDK's warnings reach the playground's Log, such as a capture before init. */
test("the playground's log shows the SDK's warning for a capture before init", async ({ page }) => {
  await page.goto(fromDisk("playground"))
  await page.click("#capture")
  await expect(page.locator("#preview")).toContainText("press HintDot.init first")
  await expect(page.locator("#log")).toContainText("[HintDot] HintDot.captureFeedbackScreenshot was called before HintDot.init")
})
