export {}

declare global {
  interface HintDotExamples {
    /** Shows a popup on each click of `button`: the error is queued, then sent, only counted, or why it is not. */
    showErrorToasts(button: HTMLElement, hintdot: { readonly consent: string; status(): { queued: number } | null }): void
  }
  interface Window {
    /** The examples' shared helpers, added by the scripts in `examples/shared`. */
    HintDotExamples: HintDotExamples
  }
}
