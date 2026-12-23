/*
 * The note under an example's game: where its events go and what the player answered about consent. The
 * examples take their key and service from the page's address, so a developer who opens one without them
 * plays a game whose every event the server refuses, and nothing on the page says so.
 *
 * A plain script, not a module, so an example works opened from disk (file://), where browsers refuse to import
 * modules. It adds its functions to `window.HintDotExamples`. A bundler imports it for that side effect.
 */

(() => {
  const DEFAULT_ENDPOINT = "https://api.hintdot.com"

  function whereEventsGo(params) {
    if (!params.get("key")) {
      return "No app key in the address: the server refuses every event. Create a Game app on hintdot.com, "
        + "copy the key from its Setup page and open this page with ?key=<your key>."
    }
    return `Sending to ${params.get("endpoint") || DEFAULT_ENDPOINT}. The events show in the app's reports.`
  }

  function consentLine(consent) {
    if (consent === "granted") return "Consent: given."
    if (consent === "denied") return "Consent: refused, nothing is sent. Clear this site's data to be asked again."
    return "Consent: not asked yet. Nothing is sent before the player's answer."
  }

  /**
   * Fills `element` with the note and keeps its consent line current, since the game asks the question later.
   *
   * @param {HTMLElement} element where the note goes
   * @param {{ consent: string }} hintdot the SDK's `HintDot`, after `init`
   */
  function showSetupNote(element, hintdot) {
    const where = document.createElement("p")
    where.textContent = whereEventsGo(new URLSearchParams(location.search))
    const consent = document.createElement("p")
    element.replaceChildren(where, consent)
    const update = () => { consent.textContent = consentLine(hintdot.consent) }
    update()
    setInterval(update, 1000)
  }

  const examples = (window.HintDotExamples ??= {})
  examples.showSetupNote = showSetupNote
})()
