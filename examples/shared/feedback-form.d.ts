/*
 * The parts of HintDot the form uses, written out rather than imported: a game bundling the SDK from npm gets its
 * classes from the package's own declarations, and a class with private members matches only itself.
 */
interface FormMarkup {
  readonly canvas: HTMLCanvasElement
  readonly width: number
  readonly height: number
  readonly markCount: number
  startLine(x: number, y: number, thickness: number, color?: string): void
  continueLine(x: number, y: number): void
  addBox(x0: number, y0: number, x1: number, y1: number, color?: string): void
  undo(): boolean
  toPicture(clientX: number, clientY: number): { x: number; y: number } | null
  toPictureLength(cssPixels: number): number
}

interface FormSdk {
  sendFeedback(text: string, category?: "bug" | "idea" | "other" | null, props?: Record<string, unknown> | null,
    attachDetails?: boolean, attachScreenshot?: boolean, attachSave?: boolean): void
  setFeedbackScreenshot(edited: never): void
  discardFeedback(): void
  HintDotScreenshotMarkup: { create(picture: HTMLCanvasElement | HTMLImageElement | null): FormMarkup | null }
}

declare global {
  interface HintDotExamples {
    /** Opens the markup editor over the page. Done burns the marks into the picture that is sent, then calls `onDone`. */
    openMarkupEditor(hintdot: FormSdk, markup: FormMarkup, onDone: () => void): void
    /**
     * Opens the example's feedback form. `preview` is what `HintDot.captureFeedbackScreenshot` returned when the player
     * pressed the button: the form shows it with an "Attach screenshot" check and a markup editor. `save` is what
     * `HintDot.captureFeedbackSave` returned at the same press: the form offers it with its size, unticked. `props` go
     * with the message, `onClose` runs when the form closes, sent or not.
     */
    openFeedbackForm(
      hintdot: FormSdk,
      options?: {
        preview?: HTMLCanvasElement | null
        save?: Promise<number> | null
        props?: Record<string, unknown>
        onClose?: (sent: boolean) => void
      },
    ): void
  }
  interface Window {
    /** The examples' shared helpers, added by the scripts in `examples/shared`. */
    HintDotExamples: HintDotExamples
  }
}

export {}
