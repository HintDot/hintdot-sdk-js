import { describe, expect, it } from "vitest"
import { HintDotClient } from "../../src/core/client"
import type { ClientConfig, ClientHost } from "../../src/core/config"
import { noLock } from "../../src/core/dispatcher"
import { BASE_CONFIG, FakeClock, FakeStore, FakeTransport, TestLog, seeded, sendNow } from "./fakes"

/*
 * The requests a game's session sends, kept as JSON files in test/wire. The server's own test reads the same
 * files and checks it accepts every event and knows every field, so a change on either side that breaks the
 * other fails a test. A deliberate change to the format updates the files with `npx vitest run -u`.
 */

const PAGE = "https://html-classic.itch.zone/html/123/index.html"

/* What the browser layer reads of a desktop with Chrome: every device key the SDK may send. */
const DEVICE = {
  cpu_cores: 16,
  ram_mb: 8192,
  language: "en-US",
  device_type: "desktop",
  screen: "2560x1440",
  gpu: "NVIDIA GeForce RTX 5070 Ti",
  gpu_vendor: "NVIDIA",
  graphics_api: "WebGL 2",
  os_version: "Windows 11",
}

const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'hp')",
  "    at Enemy.hit (https://html-classic.itch.zone/html/123/game.js:41:17)",
  "    at update (https://html-classic.itch.zone/html/123/game.js:120:5)",
  "    at https://cdn.example.com/phaser.min.js:1:4096",
].join("\n")

function client(overrides: Partial<ClientConfig>) {
  const clock = new FakeClock()
  const transport = new FakeTransport()
  const host: ClientHost = {
    clock,
    transport,
    store: new FakeStore(),
    files: null,
    gzip: null,
    log: new TestLog(),
    random: seeded(7),
    isOnline: () => true,
    lock: noLock,
    pageUrl: () => PAGE,
    deviceProps: () => DEVICE,
    tabId: "tab-1",
  }
  const config: ClientConfig = {
    ...BASE_CONFIG, sdk: "js/0.1.0", engine: "phaser", engineVersion: "3.90.0", appVersion: "1.2.0", ...overrides,
  }
  const sdk = new HintDotClient(config, host)
  sdk.start()
  return { sdk, clock, transport }
}

/* Plays one session: a level failed and won, an error, a custom event, frames, then the page closes. */
async function play(sdk: HintDotClient, clock: FakeClock) {
  sdk.setQuality("High")
  sdk.gameReady(2500)
  for (let i = 0; i < 3 * 60; i++) {
    clock.advance(1000 / 60)
    sdk.frame()
  }
  sdk.track("level_start", { level: "1-1" })
  clock.advance(15_000)
  sdk.track("level_fail", { level: "1-1", cause: "enemy", seconds: 15 })
  sdk.track("level_start", { level: "1-1" })
  clock.advance(40_000)
  sdk.track("level_complete", { level: "1-1", stars: 3, perfect: true })
  sdk.reportError("TypeError", "Cannot read properties of undefined (reading 'hp')", STACK)
  sdk.track("shop_open", { tab: "skins", coins: 120 })
  await sendNow(sdk)
  clock.advance(5_000)
  sdk.quit()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/* The first answer names the app's data epoch, so the level events after it carry it. */
const ANSWER = { status: 202, body: `{"success":true,"data":{"accepted":3,"rejected":0,"refused":[],"data_epoch":1765000000000}}` }

describe("wire format", () => {
  /* Scenario C1: the full mode's events go under the install id with the session count. */
  it("a session in full mode after the yes", async () => {
    const { sdk, clock, transport } = client({ mode: "full" })
    sdk.setConsent(true)
    transport.answers.push(ANSWER)
    await sendNow(sdk)
    await play(sdk, clock)

    await expect(bodies(transport)).toMatchFileSnapshot("../wire/full-mode.json")
  })

  /* Scenario C2: the anonymous mode's events go under the week's random id. */
  it("a session in anonymous mode", async () => {
    const { sdk, clock, transport } = client({ mode: "anonymous" })
    transport.answers.push(ANSWER)
    await sendNow(sdk)
    await play(sdk, clock)

    await expect(bodies(transport)).toMatchFileSnapshot("../wire/anonymous-mode.json")
  })
})

function bodies(transport: FakeTransport): string {
  return JSON.stringify(transport.requests.map((request) => request.body), null, 2) + "\n"
}
