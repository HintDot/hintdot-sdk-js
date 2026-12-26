/*
 * The examples' feedback form: what a game draws around HintDot.sendFeedback, since the SDK ships no form. The
 * message, a category, the screenshot taken when the player pressed the button with an "Attach screenshot" check
 * (ticked), and an "Attach technical details" check (unticked) with the list of what it attaches. The screenshot
 * opens a markup editor over the whole page: a pen, a box that hides a part, Undo, Done.
 *
 * A plain script, not a module, so an example works opened from disk (file://), where browsers refuse to import
 * modules. It adds its functions to `window.HintDotExamples`. A bundler imports it for that side effect.
 */

(() => {
  const MAX_LENGTH = 4096
  const PEN_WIDTH = 4 // CSS pixels: the same on screen at any picture size

  const STYLE = `
  .hdf-veil { position: fixed; inset: 0; background: #000a; display: flex; align-items: center; justify-content: center; z-index: 20; font: 14px system-ui, sans-serif; color: #eee; }
  .hdf-form { background: #263043; border-radius: 8px; padding: 16px; width: min(440px, calc(100vw - 32px)); box-shadow: 0 8px 32px #000a; display: flex; flex-direction: column; gap: 10px; }
  .hdf-form h2 { margin: 0; font-size: 17px; }
  .hdf-form textarea { font: inherit; min-height: 96px; resize: vertical; padding: 6px; border-radius: 4px; border: 1px solid #4a5670; background: #1d2330; color: inherit; }
  .hdf-row { display: flex; gap: 8px; align-items: center; }
  .hdf-count { margin-left: auto; color: #9aa3b5; font-size: 12px; }
  .hdf-note { color: #9aa3b5; font-size: 12px; margin: 2px 0 0 22px; }
  .hdf-shot { display: flex; gap: 10px; align-items: flex-start; }
  .hdf-shot canvas { width: 160px; height: auto; border: 1px solid #4a5670; border-radius: 4px; cursor: pointer; }
  .hdf-buttons { display: flex; gap: 8px; justify-content: flex-end; }
  .hdf-veil button { font: inherit; padding: 6px 12px; }
  .hdf-editor { position: fixed; inset: 0; background: #000e; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; z-index: 30; font: 14px system-ui, sans-serif; color: #eee; }
  .hdf-editor canvas { touch-action: none; cursor: crosshair; box-shadow: 0 0 0 1px #4a5670; }
  .hdf-editor button[aria-pressed="true"] { outline: 2px solid #f0ad4e; }
  .hdf-stage { position: relative; }
  .hdf-drag { position: absolute; border: 2px dashed #f0ad4e; pointer-events: none; }
  `

  function ensureStyle() {
    if (document.getElementById("hdf-style")) return
    const style = document.createElement("style")
    style.id = "hdf-style"
    style.textContent = STYLE
    document.head.append(style)
  }

  function element(tag, props = {}, children = [], attributes = {}) {
    const node = Object.assign(document.createElement(tag), props)
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
    node.append(...children)
    return node
  }

  /* Keys typed in a form must not reach the game's own key handlers on the window. */
  function keepKeys(node) {
    for (const type of ["keydown", "keyup"]) node.addEventListener(type, (e) => e.stopPropagation())
  }

  /* A copy of `picture` on a canvas of its own, for the thumbnail. */
  function copyOf(picture) {
    const copy = element("canvas", { width: picture.width, height: picture.height })
    copy.getContext("2d").drawImage(picture, 0, 0)
    return copy
  }

  /**
   * Opens the markup editor over the page for `markup` (a HintDot.HintDotScreenshotMarkup). Done passes it to
   * HintDot.setFeedbackScreenshot, so the marks are burned into the picture that is sent, and calls `onDone`.
   *
   * @param {typeof window.HintDot} hintdot the SDK's HintDot
   * @param {object} markup the screenshot's markup
   * @param {() => void} onDone called after Done, not after Cancel
   */
  function openMarkupEditor(hintdot, markup, onDone) {
    ensureStyle()
    let tool = "pen"
    let boxFrom = null
    const drag = element("div", { className: "hdf-drag", hidden: true })
    const stage = element("div", { className: "hdf-stage" }, [markup.canvas, drag])
    const pen = element("button", { type: "button", textContent: "Pen" })
    const hide = element("button", { type: "button", textContent: "Hide" })
    const undo = element("button", { type: "button", textContent: "Undo" })
    const done = element("button", { type: "button", textContent: "Done" })
    const editor = element("div", { className: "hdf-editor" }, [
      stage,
      element("div", { className: "hdf-row" }, [pen, hide, undo, done]),
      element("div", { className: "hdf-note", textContent: "Draw to point at the problem. Hide covers a name or a chat with a box." }),
    ], { role: "dialog", "aria-label": "Mark up the screenshot" })
    keepKeys(editor)

    /* The picture as large as the window allows, at most its own size. */
    const scale = Math.min(1, (innerWidth - 48) / markup.width, (innerHeight - 140) / markup.height)
    markup.canvas.style.width = `${Math.round(markup.width * scale)}px`
    markup.canvas.style.height = `${Math.round(markup.height * scale)}px`

    const choose = (next) => {
      tool = next
      pen.setAttribute("aria-pressed", String(tool === "pen"))
      hide.setAttribute("aria-pressed", String(tool === "box"))
    }
    choose("pen")
    pen.onclick = () => choose("pen")
    hide.onclick = () => choose("box")
    undo.onclick = () => markup.undo()

    const showDrag = (from, e) => {
      const box = markup.canvas.getBoundingClientRect()
      const x = Math.max(box.left, Math.min(box.right, e.clientX))
      const y = Math.max(box.top, Math.min(box.bottom, e.clientY))
      Object.assign(drag.style, {
        left: `${Math.min(from.clientX, x) - box.left}px`, top: `${Math.min(from.clientY, y) - box.top}px`,
        width: `${Math.abs(x - from.clientX)}px`, height: `${Math.abs(y - from.clientY)}px`,
      })
      drag.hidden = false
    }
    markup.canvas.onpointerdown = (e) => {
      const at = markup.toPicture(e.clientX, e.clientY)
      if (!at) return
      markup.canvas.setPointerCapture(e.pointerId)
      if (tool === "pen") markup.startLine(at.x, at.y, markup.toPictureLength(PEN_WIDTH))
      else {
        boxFrom = { clientX: e.clientX, clientY: e.clientY, at }
        showDrag(boxFrom, e)
      }
    }
    markup.canvas.onpointermove = (e) => {
      if (!markup.canvas.hasPointerCapture(e.pointerId)) return
      if (tool === "box" && boxFrom) return showDrag(boxFrom, e)
      const box = markup.canvas.getBoundingClientRect()
      /* A stroke that leaves the picture is cut at its edge rather than broken. */
      const at = markup.toPicture(Math.max(box.left, Math.min(box.right, e.clientX)), Math.max(box.top, Math.min(box.bottom, e.clientY)))
      if (at) markup.continueLine(at.x, at.y)
    }
    markup.canvas.onpointerup = (e) => {
      if (tool !== "box" || !boxFrom) return
      const box = markup.canvas.getBoundingClientRect()
      const to = markup.toPicture(Math.max(box.left, Math.min(box.right, e.clientX)), Math.max(box.top, Math.min(box.bottom, e.clientY)))
      if (to) markup.addBox(boxFrom.at.x, boxFrom.at.y, to.x, to.y)
      boxFrom = null
      drag.hidden = true
    }
    done.onclick = () => {
      /* The original stays kept when nothing was drawn: no second encoding. */
      if (markup.markCount > 0) hintdot.setFeedbackScreenshot(markup)
      editor.remove()
      onDone()
    }
    document.body.append(editor)
  }

  /**
   * Opens the feedback form. `preview` is what HintDot.captureFeedbackScreenshot returned when the player pressed the
   * button, null when no picture was taken: the form then has no screenshot part.
   *
   * @param {typeof window.HintDot} hintdot the SDK's HintDot
   * @param {{ preview?: HTMLCanvasElement | null, save?: Promise<number> | null, props?: Record<string, unknown>,
   *   onClose?: (sent: boolean) => void }} options
   *   `save` is what `HintDot.captureFeedbackSave` returned at the press: the form offers the save, unticked, and shows
   *   its size once it is there. `props` go with the message (the level), `onClose` runs when the form closes, sent or not
   */
  /* 245 KB, 2.3 MB: what the form says beside the save. */
  function sizeText(bytes) {
    return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
  }

  function openFeedbackForm(hintdot, { preview = null, save = null, props = {}, onClose = () => {} } = {}) {
    ensureStyle()
    const text = element("textarea", { maxLength: MAX_LENGTH, placeholder: "What happened? What did you expect?" })
    const count = element("span", { className: "hdf-count", textContent: `0 / ${MAX_LENGTH}` })
    const category = element("select", {}, [
      element("option", { value: "bug", textContent: "Bug" }),
      element("option", { value: "idea", textContent: "Idea" }),
      element("option", { value: "other", textContent: "Other" }),
    ])
    const details = element("input", { type: "checkbox" })
    const send = element("button", { type: "submit", textContent: "Send", disabled: true })
    const cancel = element("button", { type: "button", textContent: "Cancel" })
    const parts = [
      element("h2", { textContent: "Report a problem" }),
      element("div", { className: "hdf-row" }, [element("label", { textContent: "Kind " }, [category]), count]),
      text,
    ]

    let attachShot = null
    if (preview) {
      let markup = null
      let thumbnail = copyOf(preview)
      attachShot = element("input", { type: "checkbox", checked: true })
      const markUp = element("button", { type: "button", textContent: "Mark up" })
      const shot = element("div", { className: "hdf-shot" }, [
        thumbnail,
        element("div", {}, [element("label", {}, [attachShot, " Attach screenshot"]), element("div", {}, [markUp])]),
      ])
      const edit = () => {
        markup ??= hintdot.HintDotScreenshotMarkup.create(preview)
        if (!markup) return
        veil.hidden = true
        openMarkupEditor(hintdot, markup, () => {
          const next = copyOf(markup.canvas)
          thumbnail.replaceWith(next)
          thumbnail = next
          thumbnail.onclick = edit
          attachShot.checked = true
          veil.hidden = false
        })
      }
      thumbnail.onclick = edit
      markUp.onclick = edit
      parts.push(shot)
    }
    /* Off until the player ticks it: the player does not see what a save holds. */
    let attachSave = null
    if (save) {
      attachSave = element("input", { type: "checkbox" })
      const label = element("span", { textContent: " Attach save" })
      /* A game may need minutes for its save: the player ticks it and sends without waiting. */
      const note = element("div", { className: "hdf-note", textContent: "Being prepared, follows your message while the page is open." })
      const row = element("div", {}, [element("label", {}, [attachSave, label]), note])
      parts.push(row)
      save.then((size) => {
        if (size < 0) {
          attachSave.checked = false
          row.remove()
        } else {
          label.textContent = ` Attach save (${sizeText(size)})`
          note.textContent = "Your progress, to replay the bug."
        }
      })
    }
    parts.push(
      element("div", {}, [
        element("label", {}, [details, " Attach technical details"]),
        element("div", { className: "hdf-note", textContent: "Game version, platform and the last lines of the game's console." }),
      ]),
      element("div", { className: "hdf-buttons" }, [cancel, send]),
    )

    const form = element("form", { className: "hdf-form" }, parts)
    const veil = element("div", { className: "hdf-veil" }, [form], { role: "dialog", "aria-label": "Report a problem" })
    keepKeys(veil)
    const close = (sent) => {
      veil.remove()
      /* The player changed their mind: the picture and the save the SDK took at the press go too. */
      if (!sent) hintdot.discardFeedback()
      onClose(sent)
    }
    text.oninput = () => {
      count.textContent = `${text.value.length} / ${MAX_LENGTH}`
      send.disabled = !text.value.trim()
    }
    cancel.onclick = () => close(false)
    veil.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !veil.hidden) close(false)
    })
    form.onsubmit = (e) => {
      e.preventDefault()
      if (!text.value.trim()) return
      hintdot.sendFeedback(text.value, category.value, props, details.checked, attachShot?.checked === true,
        attachSave?.checked === true)
      close(true)
    }
    document.body.append(veil)
    text.focus()
  }

  const examples = (window.HintDotExamples ??= {})
  examples.openMarkupEditor = openMarkupEditor
  examples.openFeedbackForm = openFeedbackForm
})()
