import { HintDot } from "hintdot-sdk-js"
import { type GameObjects, Input, Scene } from "phaser"
import { ENEMY_SIZE, GOAL_SIZE, type Level, LEVELS_KEY, overlaps, PLAYER_SIZE, type Rect } from "../levels"
import { fitCamera, HEIGHT, textStyle, WIDTH } from "../view"

const START: [number, number] = [20, 20]
/* Pixels a second. */
const SPEED = 180
const WALL = 0xd9534f
const ENEMY = 0xa45ee5
const GOAL = 0x5cb85c
const PLAYER = 0xf0ad4e
const DEAD = 0x777777

type Keys = Record<"up" | "down" | "left" | "right" | "w" | "a" | "s" | "d" | "r", Input.Keyboard.Key>

/*
 * One level: reach the goal before the time runs out, without touching a wall or an enemy. A death sends
 * `level_fail` with its reason and starts the level again, so every attempt is its own `level_start`.
 */
export class LevelScene extends Scene {
  private levels: Level[] = []
  private index = 0
  private player!: GameObjects.Rectangle
  private enemies: GameObjects.Rectangle[] = []
  private hud!: GameObjects.Text
  private keys!: Keys
  /* Milliseconds played, summed from frames: a hidden tab does not spend the level's time. */
  private elapsed = 0
  private over = false

  constructor() {
    super("level")
  }

  private get level(): Level {
    return this.levels[this.index]!
  }

  /** The level being played, from 1: sent with a feedback message. */
  get number(): number {
    return this.index + 1
  }

  create(data: { index: number }): void {
    this.levels = this.cache.json.get(LEVELS_KEY) as Level[]
    this.index = data.index
    fitCamera(this)
    this.elapsed = 0
    this.over = false

    for (const [x, y, w, h] of this.level.walls) this.add.rectangle(x, y, w, h, WALL).setOrigin(0)
    const [gx, gy] = this.level.goal
    this.add.rectangle(gx, gy, GOAL_SIZE, GOAL_SIZE, GOAL).setOrigin(0)
    this.enemies = this.level.enemies.map((enemy) => {
      const body = this.add.rectangle(enemy.from[0], enemy.from[1], ENEMY_SIZE, ENEMY_SIZE, ENEMY).setOrigin(0)
      this.tweens.add({ targets: body, x: enemy.to[0], y: enemy.to[1], duration: enemy.ms, yoyo: true, repeat: -1,
        ease: "Sine.easeInOut" })
      return body
    })
    this.player = this.add.rectangle(START[0], START[1], PLAYER_SIZE, PLAYER_SIZE, PLAYER).setOrigin(0)
    this.hud = this.add.text(WIDTH - 6, 4, "", textStyle({ fontSize: "14px" })).setOrigin(1, 0).setDepth(1)
    this.keys = this.input.keyboard!.addKeys({ up: "UP", down: "DOWN", left: "LEFT", right: "RIGHT", w: "W", a: "A",
      s: "S", d: "D", r: "R" }) as Keys

    HintDot.levelStart(this.number)
  }

  override update(_time: number, delta: number): void {
    if (this.over) return
    if (Input.Keyboard.JustDown(this.keys.r)) {
      this.scene.restart({ index: this.index })
      return
    }
    this.elapsed += delta
    this.move(delta)
    const left = this.level.timeLimit - this.elapsed / 1000
    this.hud.setText(`Level ${this.number}   ${Math.max(0, left).toFixed(1)} s`)

    const player: Rect = [this.player.x, this.player.y, PLAYER_SIZE, PLAYER_SIZE]
    if (this.level.walls.some((wall) => overlaps(player, wall))) this.die("wall")
    else if (this.enemies.some((e) => overlaps(player, [e.x, e.y, ENEMY_SIZE, ENEMY_SIZE]))) this.die("enemy")
    else if (left <= 0) this.die("timeout")
    else if (overlaps(player, [...this.level.goal, GOAL_SIZE, GOAL_SIZE])) this.complete()
  }

  private move(delta: number): void {
    const k = this.keys
    const step = (SPEED * delta) / 1000
    const dx = (k.right.isDown || k.d.isDown ? 1 : 0) - (k.left.isDown || k.a.isDown ? 1 : 0)
    const dy = (k.down.isDown || k.s.isDown ? 1 : 0) - (k.up.isDown || k.w.isDown ? 1 : 0)
    this.player.x = Math.max(0, Math.min(WIDTH - PLAYER_SIZE, this.player.x + dx * step))
    this.player.y = Math.max(0, Math.min(HEIGHT - PLAYER_SIZE, this.player.y + dy * step))
  }

  private die(reason: "wall" | "enemy" | "timeout"): void {
    this.over = true
    HintDot.levelFail(this.number, reason)
    this.player.setFillStyle(DEAD)
    this.cameras.main.shake(200, 0.01)
    this.time.delayedCall(400, () => this.scene.restart({ index: this.index }))
  }

  private complete(): void {
    this.over = true
    HintDot.levelComplete(this.number, Math.round(this.elapsed / 10) / 100)
    if (this.index + 1 < this.levels.length) {
      this.scene.restart({ index: this.index + 1 })
    } else {
      HintDot.track("game_finished")
      this.scene.start("menu", { won: true })
    }
  }
}
