## Unreleased

* **How often an error came:** an error thrown again and again is still sent once per session, and HintDot now shows
  how many times it came in each session. The count goes about once a minute, when the player leaves the tab and at the session's
  end.

## 0.1.0-rc.4

* **How long the game takes to start:** call `HintDot.gameReady()` when the player can play, usually when the menu is up.
  The session's end carries the time from the opening of the page, and HintDot shows it with the share of players who
  left while the game was loading. `collectStartup: false` turns it off.
* **An idea category for feedback:** `sendFeedback(text, "idea")` beside `"bug"` and `"other"`. The examples' form has
  Bug, Idea and Other.
* **The app's data deleted on HintDot starts the install again:** every batch names the data epoch it was made for. A batch the server
  refuses as made for deleted data (HTTP 409, `DATA_EPOCH_CHANGED`) drops what was queued but the players' feedback messages, which go again (one written offline after the deletion is kept), ends the open session
  without a `session_end` and starts a new one at the next tick, event or return to the front, with `session_start`,
  `session_num` 1 and `first_launch`, under the same install id. Stability, Retention and the first-session funnel see
  the player again without a restart of the game.
* **A screenshot with the player's message:** `HintDot.captureFeedbackScreenshot(canvas)` takes the game's canvas
  when the player presses the report button and returns it for the form's preview. `sendFeedback(..., attachDetails,
  attachScreenshot)` sends it as a JPEG after the message, 1280 pixels on the long side by default (`screenshotSize`,
  `screenshotQuality`). With consent it waits in the browser's IndexedDB until it went, so a tab closed or offline
  sends it at the next visit. Without consent it lives in memory only.
* **The player marks up the screenshot:** `HintDot.HintDotScreenshotMarkup` draws pen strokes and boxes that hide a
  name or a chat, with Undo, on a canvas the game shows in its own editor. `HintDot.setFeedbackScreenshot(markup)`
  replaces the picture, so the original never leaves the device.
* **The examples report a problem:** the canvas game has a "Report a problem" button that pauses the game and opens a
  form with the screenshot and its markup editor. The Phaser example has the same button, its picture taken with
  Phaser's `renderer.snapshot`, since its WebGL canvas reads empty outside the frame. The playground has a button for
  each new call.
* **The player's save with the message:** `HintDot.setFeedbackSaveProvider` registers how the SDK gets the game's save
  (a string, an `ArrayBuffer` or a `Uint8Array`, or a promise of one), `HintDot.captureFeedbackSave()` takes it when
  the player presses the report button and resolves with its size after gzip, and `sendFeedback(..., attachSave)`
  sends it after the message with its name and time. It is compressed with the browser's `CompressionStream`
  and waits in IndexedDB with consent. The examples' form offers "Attach save" with its size, off until the
  player ticks it, and the playground has a button for it. A save that fails or takes long to upload never holds a
  screenshot: each retries on its own.
* **The verbose log names the server that gave no answer,** so a forgotten port shows, and says that a message without
  consent is still waiting to be sent.
* **A save that takes the game long:** the save provider gets an `AbortSignal`, aborted when nobody needs the save any more.
  The examples' form lets the player tick a save that is still being made and send without waiting.
* **`HintDot.discardFeedback()`:** call it when the player closes the form without sending. The picture and the save the
  SDK took are dropped.
* **Feedback files wait by size, not by number:** any number of screenshots and saves waits for a connection, up to
  `maxFeedbackFilesMb`, 200 MB by default. Past it the oldest file goes and its message is still sent. Without consent
  they wait in memory, at most 25 MB. How large one file may be the service decides, and the console shows its reason.
* **A screenshot or save the service does not store** (HTTP 409: the app takes none, or the player reached the day's
  limit set in the app's settings) is dropped with a console warning that says so.
* **`Transport.postFile`** replaces `postJpeg`, for a screenshot and a save. A transport of your own implements it.
* **The graphics card goes as the browser names it:** `gpu` and `gpu_vendor` in `session_start` carry WebGL's own
  text, ANGLE's long description included. HintDot reads it down to the card, so Stability shows one row per card as
  before.

## 0.1.0-rc.3

* **`app_update` says what changed:** a new property `changed` with the value `version` (a new version number) or `rebuild` (a new build of the same version).

## 0.1.0-rc.2

* **Events go to `/v1/events`**, not `/api/v1/events`. The endpoint stays `https://api.hintdot.com`.
* **Player feedback:** `HintDot.sendFeedback(text, "bug", props, attachDetails)` sends a message the player wrote in
  the game's own form, at once. With consent, or in anonymous mode, it belongs to the session, so the Feedback screen
  shows what the player did before it. Without consent it is still sent, as the message alone, held in memory and
  never stored, and a tab that closes before it went hands it to the browser to send. With `attachDetails` it carries
  the game's last console lines, every absolute path cut to its file name and every URL without its query. At most 5
  messages a minute.
* **Nothing before the player answers:** full mode no longer keeps events in memory until the consent answer. They
  are dropped, and a "yes" starts the install's first session at that moment, with `session_start` and
  `first_launch`. A "yes" in another tab starts a session in this one too. `status()` has no `held` count.
* **The canvas example asks first:** its game starts after the consent answer.
* **A hidden tab stays hidden:** a tab hidden before the consent answer starts its session inactive when the yes
  comes from another tab, so it sends no heartbeat as played.

## 0.1.0-rc.1

First version.

* **One file for a `<script>` tag** (`hintdot.min.js`) and an ES module with type declarations. No
  dependencies.
* **Queue in `localStorage`** with batches and backoff. A full queue drops ordinary events first and keeps
  `session_start` and `session_end`. A closed tab, a reload and days offline lose nothing.
* **Sessions** from the page's visibility and focus, with recovery of a session a closed tab left open, and
  `heartbeat` with the engaged time so far.
* **Consent modes.** Full mode sends nothing until the player answers. Anonymous mode collects without an
  identifier. An opt-out stops everything.
* **Levels** with `attempt` and `passes` counted on the device. "Delete all data" in HintDot resets them too: the
  server names the app's data epoch in each answer, and a new one clears the counts in every tab of the game.
* **Frame rate** on `session_end`, with `setLoading` and `setQuality`. The browser's animation frames by default,
  or the game's own with `collectFps: "manual"` and `HintDot.frame()`.
* **Device** on `session_start`: cores, memory, graphics card, screen, language, device type, and the OS
  version from client hints in Chromium browsers (Windows 11 apart from 10). The screen is in physical pixels
  and stays 1920x1080 under Windows scaling or a page zoom, not one pixel off.
* **Errors** from uncaught errors, unhandled rejections and the console, with parsed frames.
* **Tabs.** Each tab plays its own session, one sends at a time, and a consent answer reaches every tab.
