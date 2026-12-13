import { expect, test, type Frame, type Page } from "@playwright/test"

/*
 * The canvas example as a portal shows it: the page on 127.0.0.1, the game in an iframe on localhost, another
 * site, as itch.io shows a game from itch.zone. The stub server keeps what the SDK sends.
 */

const SERVER = "http://127.0.0.1:4100"
const GAME = "http://localhost:4101/examples/canvas/index.html?key=hd_e2e&endpoint=http://127.0.0.1:4100"

type Received = { name: string; event_id: string; session_id: string; install_id?: string; props: Record<string, unknown>; frames?: { in_app: boolean; file: string }[]; _sdk: string }

async function received(page: Page): Promise<Received[]> {
  return (await page.request.get(`${SERVER}/__events`)).json() as Promise<Received[]>
}

async function waitFor(page: Page, check: (events: Received[]) => boolean): Promise<Received[]> {
  let events: Received[] = []
  await expect.poll(async () => check(events = await received(page)), { timeout: 15_000 }).toBe(true)
  return events
}

async function openGame(page: Page): Promise<Frame> {
  await page.goto(`${SERVER}/test/e2e/portal.html?game=${encodeURIComponent(GAME)}`)
  const element = await page.waitForSelector("#game")
  const frame = (await element.contentFrame())!
  await frame.waitForSelector("#consent", { state: "attached" })
  return frame
}

test.beforeEach(async ({ request }) => {
  await request.post(`${SERVER}/__reset`)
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
