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
HintDot.setLoading(true)                // around a load the game waits for, kept out of the frame rate
HintDot.setOptOut(true)                 // "do not count me" in settings: nothing is sent at all
```

Every call made before `init` waits for it. No call throws: a problem, such as a bad event name, is a
warning in the console with a `[HintDot]` prefix.

### Options

| Option | Default | |
|---|---|---|
| `apiKey` | | The app's key from the HintDot dashboard. Required. |
| `mode` | `"full"` | `full` sends nothing until `setConsent(true)`, then counts returning players. `anonymous` collects at once without an identifier: your choice for the whole game, which needs a legal basis without consent. |
| `appVersion`, `build` | `""` | A new one is reported once as `app_update`. |
| `engine`, `engineVersion` | `""` | `phaser`, `pixi`, `construct`, empty for a plain canvas. |
| `debug` | true on `localhost` and `file:` | Development events: hidden in reports, sent every 2 seconds. |
| `reportLevel` | `"warnings"` | `none`, `exceptions` (uncaught errors and rejections), `errors` (adds `console.error`), `warnings` (adds `console.warn`), `logs` (adds every console line). |
| `collectFps` | `true` | The frame rate, from `requestAnimationFrame`, sent on `session_end`. |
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
- `examples/canvas/`: a small game on a plain canvas, the one the end-to-end tests play.
- `examples/playground/`: every call of the SDK on one page, with its status and log.

Open an example after `npm run build` with `?key=<key>&endpoint=<url>` in the address.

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
