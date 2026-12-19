## Unreleased

* **`app_update` says what changed:** its new property `changed` is `version` or `rebuild`. A new build of the same
  version showed `previous_version` equal to the current one and read as a mistake.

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
