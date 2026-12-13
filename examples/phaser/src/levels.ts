/* A rectangle in game pixels: x, y, width, height. */
export type Rect = [number, number, number, number]

/* An enemy walks from `from` to `to` and back, `ms` each way. */
export interface Enemy {
  from: [number, number]
  to: [number, number]
  ms: number
}

/* One level of `levels.json`. */
export interface Level {
  timeLimit: number
  goal: [number, number]
  walls: Rect[]
  enemies: Enemy[]
}

/* The levels' key in Phaser's JSON cache. */
export const LEVELS_KEY = "levels"

export const PLAYER_SIZE = 16
export const ENEMY_SIZE = 16
export const GOAL_SIZE = 24

export function overlaps([ax, ay, aw, ah]: Rect, [bx, by, bw, bh]: Rect): boolean {
  return ax + aw > bx && ax < bx + bw && ay + ah > by && ay < by + bh
}
