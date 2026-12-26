# hintdot-sdk-js

[HintDot](https://hintdot.com) analytics for browser games: sessions, levels, frame rate and errors, queued in
the browser and sent in batches. For a plain HTML5 canvas and for engines such as Phaser, PixiJS or Construct,
on itch.io or your own site. A Unity WebGL game uses the Unity SDK instead.

No dependencies. One file of about 14 KB gzipped.

## Install

The package is not on npm yet. Take `hintdot.min.js` from a release on
[Releases](https://github.com/HintDot/hintdot-sdk-js/releases) and put it in your game's folder, next to
`index.html`:

```html
<script src="hintdot.min.js"></script>
```

The file ships inside your game, so it never changes under a released build and your game does not depend on
another server to load. On itch.io it goes into the zip you upload.

## Use

```js
HintDot.init({ apiKey: "your-key", appVersion: "1.0.0" })

HintDot.setConsent(true)               // after the player agrees: nothing is sent before it
HintDot.levelStart("1-1")
HintDot.levelComplete("1-1", 42.5)      // seconds, optional
HintDot.levelFail("1-1", "fell")        // reason, optional
HintDot.track("item_bought", { item: "sword", price: 120 })
HintDot.gameReady()                     // the menu is up: how long the player waited for it
HintDot.setLoading(true)                // around a load the game waits for, kept out of the frame rate
HintDot.setOptOut(true)                 // "do not count me" in settings: nothing is sent at all
HintDot.sendFeedback(text, "bug", { level: "1-1" }, attachDetails, attachScreenshot, attachSave) // from the game's own form
```

`sendFeedback` takes what the player wrote, `"bug"`, `"idea"` or `"other"`, and whether the player ticked "Attach technical
details" in the game's form (off until ticked): then the game's last console lines go with the message. Without
consent the message is still sent, alone, with no id or session.

### A screenshot with the message

Take the picture when the player presses the game's "report a bug" button, before the form covers the game, and show
it in the form with an "Attach screenshot" check, ticked:

```js
reportButton.onclick = () => {
  const preview = HintDot.captureFeedbackScreenshot(gameCanvas) // a canvas for the form, or null
  openForm(preview)
}
// on Send
HintDot.sendFeedback(form.text, "bug", { level }, form.attachDetails, form.attachScreenshot)
```

Without an argument the largest canvas on the page is taken. Only the canvas is in the picture, not the page's HTML
over it. A WebGL canvas reads as empty outside the game's own frame: pass the engine's snapshot (Phaser's
`game.renderer.snapshot`), or create the context with `preserveDrawingBuffer: true`. The picture is scaled to 1280
pixels on its long side (`screenshotSize`) and goes as a JPEG after the message. With consent it waits in the
browser's IndexedDB until then, so a tab closed or offline sends it at the next visit.

The player can draw on it before sending: a pen to point at the problem, a box to hide a name or a chat.
`HintDot.HintDotScreenshotMarkup` does the drawing, the game draws the editor. On Done,
`HintDot.setFeedbackScreenshot(markup)` replaces the picture, and the original never leaves the device:

```js
const markup = HintDot.HintDotScreenshotMarkup.create(preview)
editor.append(markup.canvas)
markup.canvas.onpointerdown = (e) => {
  const at = markup.toPicture(e.clientX, e.clientY)
  if (at) markup.startLine(at.x, at.y, markup.toPictureLength(4)) // continueLine on pointermove
}
hideButton.onclick = () => markup.addBox(x0, y0, x1, y1) // corners in the picture's pixels
undoButton.onclick = () => markup.undo()
doneButton.onclick = () => HintDot.setFeedbackScreenshot(markup)
```

### The player's save with the message

The save lets you load the game where the player was and replay the bug. Register once how the SDK gets it, take it
at the same press as the screenshot (by the time the player sends, a checkpoint may be written over), and offer it in
the form with an "Attach save" check, off until the player ticks it: the player does not see what a save holds.

```js
HintDot.setFeedbackSaveProvider(() => ({ name: "save.json", data: localStorage.getItem("mygame.save") ?? "" }))
reportButton.onclick = () => {
  const preview = HintDot.captureFeedbackScreenshot(gameCanvas)
  const save = HintDot.captureFeedbackSave() // resolves with the size after gzip, -1 when there is none
  openForm(preview, save)
}
// on Send
HintDot.sendFeedback(form.text, "bug", { level }, form.attachDetails, form.attachScreenshot, form.attachSave)
// on Cancel: the picture and the save the SDK took go at once
HintDot.discardFeedback()
```

A game that needs seconds or minutes for its save returns a promise. The message never waits: the save follows it once it
is there, while the page is open. `signal` is aborted when nobody needs the save any more:
`HintDot.setFeedbackSaveProvider(async (signal) => ({ name: "world.json", data: await saveWorld(signal) }))`.

`data` is a string, an `ArrayBuffer` or a `Uint8Array`, and the provider may return a promise, for a save read from
IndexedDB. The data is copied at once and compressed with the browser's `CompressionStream` (Chrome 80, Firefox 113,
Safari 16.4 and later), off the game's frame. The service takes up to 50 MB after compression. The save goes after the
message, waits in IndexedDB with consent and stays in memory without it. A downloaded save came through the game's
public key: load it as the player's word, never with code that runs what it holds.

`examples/shared/feedback-form.js` is a whole form with the editor and the save, used by the canvas example, the
Phaser example and the playground.

Every call made before `init` waits for it. No call throws: a problem, such as a bad event name, is a
warning in the console with a `[HintDot]` prefix.

### Options

| Option | Default | |
|---|---|---|
| `apiKey` | | The app's key from the HintDot dashboard. Required. |
| `mode` | `"full"` | `full` sends nothing until `setConsent(true)`, then counts returning players. `anonymous` collects at once without an identifier: your choice for the whole game, which needs a legal basis without consent. |
| `appVersion`, `build` | `""` | A new one is reported once as `app_update`. |
| `engine`, `engineVersion` | `""` | `phaser`, `pixi`, `construct`, empty for a plain canvas. |
| `debug` | true on `localhost` and `file:` | Sends queued events every 2 seconds. The server is not told: give a game in development its own app and key. |
| `reportLevel` | `"warnings"` | `none`, `exceptions` (uncaught errors and rejections), `errors` (adds `console.error`), `warnings` (adds `console.warn`), `logs` (adds every console line). |
| `collectFps` | `true` | The frame rate, sent on `session_end`. `true` counts the browser's animation frames: the game's own when it draws on each of them (Phaser, PixiJS, Three.js and Unity by default) and slower with a heavy game, but not with a frame rate limit, a loop on `setTimeout` or a paused menu still on screen. `"manual"`: the game calls `HintDot.frame()` once per frame it draws, in Phaser `game.events.on("poststep", () => HintDot.frame())`. `false`: none. |
| `collectStartup` | `true` | How long the game took until `HintDot.gameReady()`, and whether it got there, sent on `session_end`. `false`: none. |
| `screenshotSize` | `"medium"` | The long side of a feedback screenshot: `small` (854 pixels), `medium` (1280) or `large` (1920). A smaller game is kept as it is. |
| `screenshotQuality` | `75` | The JPEG quality of a feedback screenshot, 1 to 100. |
| `maxFeedbackFilesMb` | `200` | The most space, in MB, that feedback screenshots and saves take in the browser's storage while they wait to be sent. Past it the oldest file goes, its message is still sent. The browser may allow less. Without consent they wait in memory, at most 25 MB. |
| `verboseLog` | `false` | Logs every event and send to the console. |
| `endpoint` | `https://api.hintdot.com` | |

## What it sends

- `session_start` and `session_end`. A hidden tab or a lost focus is not play time, and 30 minutes of it end
  the session. A page that closes ends its session at once. One that got no time to do so is ended on the
  next visit (`reason: recovered`).
- `heartbeat` while the game is played and quiet, and when the tab is hidden.
- `level_start`, `level_complete`, `level_fail` with `level`. The SDK adds `attempt` (the player's start of
  this level, from 1) and `passes` (their wins of it before), so replays and attempts to a first win are
  counted without reading the player's whole history.
- `first_launch` (full mode, at consent), `app_update` with `previous_version`.
- `error` for uncaught errors and unhandled rejections, and `HintDot.error(e)` for one the game caught, with
  the stack and its parsed `frames`, the game's own scripts marked in-app. Once per type and first in-app
  frame per session. Console lines by `reportLevel`. Addresses lose their query, which may hold a token.
- On `session_end`: the median frame rate, the 5th percentile and the slow seconds of play, and the quality
  level from `setQuality`.
- On `session_start`: CPU cores, memory, the graphics card and API from WebGL, the screen in physical
  pixels, the language and the device type.

Events wait in `localStorage` until the server has them, so a closed tab, a reload or days offline lose
nothing. Several tabs of one game each play their own session, and one sends at a time. An answer to the
consent question given in one tab holds in the others at once.

## Layout

- `src/core/`: the engine-free SDK (queue, sending, sessions, consent, levels, frame rate, stack parsing),
  tested with fakes for the clock, the transport and the storage.
- `src/browser/`: the browser layer (`HintDot`, the page's lifecycle, error and console hooks, `localStorage`,
  `fetch` and `sendBeacon`, Web Locks across tabs, device properties).
- `examples/canvas/`: a small game on a plain canvas, the one the end-to-end tests play. Walls, enemies and a
  time limit kill the player, each death a `level_fail` with its reason (`wall`, `enemy`, `timeout`), and each
  of the three levels is harder than the one before.
- `examples/playground/`: every call of the SDK on one page, with its status and log.
- `examples/phaser/`: the same game in Phaser 3 and TypeScript, with the SDK from npm.

## Try the examples

The examples read the app key and the service from the page's address: `?key=<key>&endpoint=<url>`. Without
`key` they send with the placeholder `hd_your_key`, which the server refuses (HTTP 401). Without `endpoint`
they send to `https://api.hintdot.com`. A note under the game says where the events go, whether the reports will
show them and what the player answered about consent (`examples/shared/setup-note.js`). A real game writes its key in `HintDot.init` instead: a game in an
iframe, as on itch.io, never sees the page's address.

To see what the SDK sends without a HintDot account, run the stub server of the end-to-end tests. It serves
the repository and keeps every event it receives:

```
npm run build
node test/e2e/server.mjs
```

Open http://127.0.0.1:4100/examples/canvas/index.html?key=hd_test&endpoint=http://127.0.0.1:4100&verbose,
press **Yes** (the default full mode sends nothing before the player's answer) and play. The events received
are at http://127.0.0.1:4100/__events, and `verbose` logs each event and send to the browser's console.

To see the events in HintDot's reports, create a Game app on hintdot.com, copy its key from the app's
Setup page, and open the example with `?key=<that key>` and no `endpoint`.

The Phaser example is built first, after the SDK, and then opened from the same server at
http://127.0.0.1:4100/examples/phaser/dist/index.html?key=hd_test&endpoint=http://127.0.0.1:4100&verbose:

```
cd examples/phaser
npm install
npm run build
```

`npm run dev` there serves it with Vite instead. The game is at the root of the address Vite prints, for example
http://localhost:5173/?key=hd_test&endpoint=http://127.0.0.1:4100&verbose. The port is the next free one when
5173 is taken. Vite serves only that example's folder, so `/examples/phaser/dist/` is the built game on the stub
server above, not a path of the dev server.

The canvas example and the playground also work opened from disk: run `npm run build` once, which puts
`hintdot.min.js` beside them, then open `examples/playground/index.html` in the browser. The playground has fields for the key and the
service, kept in the browser, and takes them from the address too. The canvas example reads them only from the
address, for example `file:///C:/.../examples/canvas/index.html?key=hd_test&endpoint=http://127.0.0.1:4100`. The shared helpers in
`examples/shared` are plain scripts for this reason, since browsers do not import modules into a page opened from
disk. The Phaser example needs its build or Vite.

## Verify

```
npm ci
npm run lint
npm test
npm run build
npx playwright install chromium firefox webkit
npm run e2e
```

`npm run e2e` plays the canvas example in Chromium, Firefox and WebKit, in an iframe of another site as
itch.io shows it.

## Contributing and security

Issues are welcome. For pull requests see [CONTRIBUTING.md](CONTRIBUTING.md). Report a vulnerability
privately as described in [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE).
