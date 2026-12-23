import { HintDot } from "hintdot-sdk-js"
import { AUTO, Game, VERSION } from "phaser"
import "../../shared/error-toast.js"
import "../../shared/feedback-form.js"
import "../../shared/setup-note.js"
import { BootScene } from "./scenes/BootScene"
import { LevelScene } from "./scenes/LevelScene"
import { MenuScene } from "./scenes/MenuScene"
import { HEIGHT, SCALE, WIDTH } from "./view"

/*
 * The key and the service come from the address for this example (?key=hd_...&endpoint=...).
 * A real game writes its key here.
 */
const params = new URLSearchParams(location.search)
HintDot.init({
  apiKey: params.get("key") || "hd_your_key",
  endpoint: params.get("endpoint") || undefined,
  appVersion: "1.0.0",
  engine: "phaser",
  engineVersion: VERSION,
  verboseLog: params.has("verbose"),
  /* The frame rate counts Phaser's steps (below): a step skipped by a frame rate limit is no frame. */
  collectFps: "manual",
})
/* A test game: consent given at once, so it sends from the first frame. A real game asks the player first. */
if (HintDot.consent === "unknown") HintDot.setConsent(true)
window.HintDotExamples.showSetupNote(document.getElementById("setup")!, HintDot)
window.HintDotExamples.showErrorToasts(document.getElementById("boom")!, HintDot)

const game = new Game({
  type: AUTO,
  parent: "game",
  /* A canvas 1.5 times the game's 480 by 320: each scene's camera zooms to fill it (view.ts). */
  width: WIDTH * SCALE,
  height: HEIGHT * SCALE,
  backgroundColor: "#1d2330",
  scene: [BootScene, MenuScene, LevelScene],
})
game.events.on("poststep", () => HintDot.frame())

/*
 * Phaser draws with WebGL here, whose canvas is empty outside the game's own frame: the screenshot comes from
 * Phaser's snapshot, taken at the end of the next frame. The game pauses while the form is open, and its keyboard is
 * off, so the letters typed in the form do not move the player.
 */
/* The game's save: the level the player is on, serialised when the player reports. */
HintDot.setFeedbackSaveProvider(() => {
  const level = game.scene.getScenes(true).find((scene): scene is LevelScene => scene instanceof LevelScene)
  return { name: "phaser-save.json", data: JSON.stringify({ level: level?.number ?? null }) }
})

document.getElementById("report")!.addEventListener("click", () => {
  /* The save at the press, as the snapshot: by the time the player sends, the game may have moved on. */
  const save = HintDot.captureFeedbackSave()
  game.renderer.snapshot((image) => {
    const preview = image instanceof HTMLImageElement ? HintDot.captureFeedbackScreenshot(image) : null
    const running = game.scene.getScenes(true)
    for (const scene of running) scene.scene.pause()
    if (game.input.keyboard) game.input.keyboard.enabled = false
    const level = running.find((scene): scene is LevelScene => scene instanceof LevelScene)
    window.HintDotExamples.openFeedbackForm(HintDot, {
      preview,
      save,
      props: level ? { level: level.number } : {},
      onClose: () => {
        if (game.input.keyboard) game.input.keyboard.enabled = true
        for (const scene of running) scene.scene.resume()
      },
    })
  })
})

document.getElementById("boom")!.addEventListener("click", () => {
  /* An uncaught error in the game's own code, outside Phaser's loop so the game goes on: reported with its stack. */
  const enemies: { takeDamage(points: number): void }[] = []
  enemies[0]!.takeDamage(10)
})
