import { HintDot } from "hintdot-sdk-js"
import { AUTO, Game, VERSION } from "phaser"
import { showErrorToasts } from "../../shared/error-toast.js"
import { showSetupNote } from "../../shared/setup-note.js"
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
showSetupNote(document.getElementById("setup")!, HintDot)
showErrorToasts(document.getElementById("boom")!, HintDot)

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

document.getElementById("boom")!.addEventListener("click", () => {
  /* An uncaught error in the game's own code, outside Phaser's loop so the game goes on: reported with its stack. */
  const enemies: { takeDamage(points: number): void }[] = []
  enemies[0]!.takeDamage(10)
})
