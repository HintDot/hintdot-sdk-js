## Unreleased

First version.

* **One file for a `<script>` tag** (`hintdot.min.js`) and an ES module with type declarations. No
  dependencies.
* **Queue in `localStorage`** with batches and backoff. A full queue drops ordinary events first and keeps
  `session_start` and `session_end`. A closed tab, a reload and days offline lose nothing.
* **Sessions** from the page's visibility and focus, with recovery of a session a closed tab left open, and
  `heartbeat` with the engaged time so far.
* **Consent modes.** Full mode sends nothing until the player answers. Anonymous mode collects without an
  identifier. An opt-out stops everything.
* **Levels** with `attempt` and `passes` counted on the device.
* **Frame rate** on `session_end`, with `setLoading` and `setQuality`.
* **Errors** from uncaught errors, unhandled rejections and the console, with parsed frames.
* **Tabs.** Each tab plays its own session, one sends at a time, and a consent answer reaches every tab.
