import { HintDot } from "hintdot-sdk-js"
import { type GameObjects, Scene } from "phaser"
import { fitCamera, textStyle, WIDTH } from "../view"

/* The title, the consent question until the player answers it, and the way into the first level. */
export class MenuScene extends Scene {
  constructor() {
    super("menu")
  }

  create(data: { won?: boolean }): void {
    fitCamera(this)
    this.add.text(WIDTH / 2, 70, data.won ? "You made it!" : "Dodge", textStyle({ fontSize: "28px" })).setOrigin(0.5)
    /* The default full mode sends nothing until the player answers. */
    if (HintDot.consent === "unknown") this.askConsent()
    else this.offerPlay()
  }

  private askConsent(): void {
    const question = this.add.text(WIDTH / 2, 140, "May this game send anonymous play statistics?",
      textStyle({ fontSize: "15px" })).setOrigin(0.5)
    const answer = (granted: boolean) => {
      HintDot.setConsent(granted)
      for (const shown of [question, yes, no]) shown.destroy()
      this.offerPlay()
    }
    const yes = this.button(200, 190, "Yes", () => answer(true))
    const no = this.button(280, 190, "No", () => answer(false))
  }

  private offerPlay(): void {
    const play = () => this.scene.start("level", { index: 0 })
    this.button(WIDTH / 2, 170, "Play", play)
    this.add.text(WIDTH / 2, 220, "or press Space", textStyle({ fontSize: "14px", color: "#9aa3b5" })).setOrigin(0.5)
    this.input.keyboard!.once("keydown-SPACE", play)
  }

  private button(x: number, y: number, label: string, onClick: () => void): GameObjects.Text {
    return this.add.text(x, y, label, textStyle({ fontSize: "18px", backgroundColor: "#3a4660", padding: { x: 12, y: 6 } }))
      .setOrigin(0.5)
      .setInteractive({ useHandCursor: true })
      .once("pointerup", onClick)
  }
}
