/*
 * A popup after the example's "Throw an error" button: what became of the error. Without it the button seems
 * to do nothing, since the game goes on and the SDK sends in the background.
 *
 * A plain script, not a module, so an example works opened from disk (file://), where browsers refuse to import
 * modules. It adds its functions to `window.HintDotExamples`. A bundler imports it for that side effect.
 */

(() => {
  const WAIT_MS = 15000

  function toastElement() {
    const toast = document.createElement("div")
    toast.setAttribute("role", "status")
    toast.style.cssText = "position:fixed;top:16px;right:16px;max-width:320px;padding:10px 14px;background:#263043;"
      + "color:#eee;border-radius:6px;font:14px system-ui,sans-serif;box-shadow:0 4px 16px #0008;z-index:10"
    document.body.append(toast)
    return toast
  }

  /**
   * Shows a popup on each click of `button`: the error is queued, then sent, or why it is not. The SDK sends an
   * error once per session and counts it when it comes again, so a second click queues nothing.
   *
   * @param {HTMLElement} button the button that throws
   * @param {{ consent: string, status(): { queued: number } | null }} hintdot the SDK's `HintDot`
   */
  function showErrorToasts(button, hintdot) {
    let toast = null
    let timer = 0
    let poll = 0
    const show = (text, closeAfterMs) => {
      toast ??= toastElement()
      toast.textContent = text
      clearTimeout(timer)
      if (closeAfterMs) timer = setTimeout(() => { toast.remove(); toast = null }, closeAfterMs)
    }
    button.addEventListener("click", () => {
      clearInterval(poll)
      if (hintdot.consent === "denied") return show("Error thrown, not sent: the player refused consent.", 5000)
      if (hintdot.consent === "unknown") return show("Error thrown, not sent: the player has not answered the consent question.", 5000)
      show("Error thrown, sending…")
      const before = hintdot.status()
      /* After every listener of this click: by then the error was thrown, and a new one is in the queue. */
      setTimeout(() => {
        const after = hintdot.status()
        if (!before || !after || after.queued > before.queued) return
        clearInterval(poll)
        show("The same error again: counted, not sent twice. Its Times on the Errors screen grow in a minute or two.", 6000)
      })
      const started = Date.now()
      poll = setInterval(() => {
        const status = hintdot.status()
        if (status && status.queued === 0) {
          clearInterval(poll)
          show("Error sent. It shows on the Errors screen.", 4000)
        } else if (Date.now() - started > WAIT_MS) {
          clearInterval(poll)
          show("Error queued, not sent yet. The browser's console says why.", 6000)
        }
      }, 300)
    })
  }

  const examples = (window.HintDotExamples ??= {})
  examples.showErrorToasts = showErrorToasts
})()
