import { HintDot } from "hintdot-sdk-js"
import { Loader, Scene } from "phaser"
import { LEVELS_KEY } from "../levels"
/*
 * Vite resolves the file's address, so it loads whatever path the page was opened at. `no-inline` keeps it a
 * file: a small one would become a `data:` address, and the loader is there to load a file.
 */
import levelsUrl from "../levels.json?url&no-inline"

/* Loads the levels, then opens the menu. */
export class BootScene extends Scene {
  constructor() {
    super("boot")
  }

  preload(): void {
    /* The seconds the game waits for its files stay out of the frame rate. */
    HintDot.setLoading(true)
    this.load.once(Loader.Events.COMPLETE, () => HintDot.setLoading(false))
    this.load.json(LEVELS_KEY, levelsUrl)
  }

  create(): void {
    this.scene.start("menu")
  }
}
