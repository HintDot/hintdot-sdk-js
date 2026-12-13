import type { Scene, Types } from "phaser"

/* The game's own coordinates, as the levels are drawn in them. */
export const WIDTH = 480
export const HEIGHT = 320
/* How much larger the page shows the game. The canvas has that many more pixels, so nothing is stretched. */
export const SCALE = 1.5

/* Shows the scene's 480 by 320 over the whole, larger canvas. */
export function fitCamera(scene: Scene): void {
  scene.cameras.main.setOrigin(0, 0).setZoom(SCALE)
}

/* A text style drawn at the canvas's resolution, so letters stay sharp under the camera's zoom. */
export function textStyle(style: Types.GameObjects.Text.TextStyle): Types.GameObjects.Text.TextStyle {
  return { ...style, resolution: SCALE }
}
