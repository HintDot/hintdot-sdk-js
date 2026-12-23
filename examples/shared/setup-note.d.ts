export {}

declare global {
  interface HintDotExamples {
    /** Fills `element` with where the example's events go and the player's consent, kept current. */
    showSetupNote(element: HTMLElement, hintdot: { readonly consent: string }): void
  }
  interface Window {
    /** The examples' shared helpers, added by the scripts in `examples/shared`. */
    HintDotExamples: HintDotExamples
  }
}
