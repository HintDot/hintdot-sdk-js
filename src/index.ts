/**
 * HintDot for browser games: sessions, levels, frame rate and errors, queued in the browser and sent in
 * batches. `HintDot` is the whole API.
 */
export { HintDot, SDK_VERSION, DEFAULT_ENDPOINT, DEFAULT_SCREENSHOT_QUALITY, type HintDotOptions } from "./browser/hintdot"
export { HintDotScreenshotMarkup } from "./browser/screenshotMarkup"
export { SCREENSHOT_SIZES, type HintDotScreenshotSize, type ScreenshotSource } from "./browser/screenshotCapture"
export type { HintDotStatus } from "./core/client"
export type { HintDotMode, HintDotReportLevel } from "./core/config"
export type { SendState } from "./core/dispatcher"
export type { FeedbackCategory } from "./core/feedback"
export type { HintDotConsent } from "./core/state"
export type { HintDotSave, HintDotSaveProvider } from "./core/save"
