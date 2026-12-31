// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "../../examples/shared/error-toast"

describe("the popup after the examples' Throw an error button", () => {
  let queued: number
  let button: HTMLButtonElement

  beforeEach(() => {
    vi.useFakeTimers()
    queued = 0
    button = document.createElement("button")
    document.body.replaceChildren(button)
    window.HintDotExamples.showErrorToasts(button, { consent: "granted", status: () => ({ queued }) })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /* The game's own listener comes after the popup's, as in the examples. */
  function click(queuesError: boolean): void {
    button.addEventListener("click", () => { if (queuesError) queued++ }, { once: true })
    button.click()
  }

  function popup(): string | null | undefined {
    return document.querySelector("[role=status]")?.textContent
  }

  it("says a new error was sent once the queue is empty", () => {
    click(true)
    vi.advanceTimersByTime(1000)
    expect(popup()).toBe("Error thrown, sending…")
    queued = 0
    vi.advanceTimersByTime(300)
    expect(popup()).toBe("Error sent. It shows on the Errors screen.")
  })

  it("says the same error again is counted, not sent", () => {
    click(true)
    vi.advanceTimersByTime(100)
    click(false)
    vi.advanceTimersByTime(100)
    expect(popup()).toMatch(/^The same error again: counted, not sent twice\./)
    queued = 0
    vi.advanceTimersByTime(1000)
    expect(popup(), "the first click's answer does not replace it").toMatch(/^The same error again/)
  })

  it("says a new session's first error was sent", () => {
    for (let session = 0; session < 2; session++) {
      click(true)
      vi.advanceTimersByTime(100)
      queued = 0
      vi.advanceTimersByTime(300)
      expect(popup()).toBe("Error sent. It shows on the Errors screen.")
    }
  })
})
