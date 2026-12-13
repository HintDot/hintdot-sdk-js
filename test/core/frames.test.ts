import { describe, expect, it } from "vitest"
import { FrameStats, addFrameProps, MAX_FPS } from "../../src/core/frames"
import type { Props } from "../../src/core/rules"
import { rig } from "./fakes"

function play(stats: FrameStats, from: number, seconds: number, fps: number, clean = true): number {
  /* Whole milliseconds, as Date.now gives them. */
  const frames = seconds * fps
  for (let i = 0; i < frames; i++) stats.frame(from + Math.round((i * 1000) / fps), clean)
  return from + seconds * 1000
}

/* Frames at 60 per second on the rig's clock, in whole milliseconds. */
function playFrames(r: ReturnType<typeof rig>, count: number): void {
  const start = r.clock.time
  for (let i = 0; i < count; i++) {
    r.clock.time = start + Math.round((i * 1000) / 60)
    r.client.frame()
  }
  r.clock.time = start + Math.round((count * 1000) / 60)
}

describe("frame rate", () => {
  /* Scenario F1. */
  it("counts whole clean seconds only", () => {
    const stats = new FrameStats()
    let now = play(stats, 0, 3, 60)
    now = play(stats, now, 1, 60, false)
    play(stats, now + 5000, 2, 30)
    const histogram = stats.histogram()
    expect(histogram[60]).toBe(3)
    expect(histogram[30]).toBe(1)
    expect(histogram.reduce((a, b) => a + b, 0), "the spoiled second and the last one, never closed, are out").toBe(4)
  })

  /* Scenario F2. */
  it("session_end carries the median, the 5th percentile and the slow seconds", () => {
    const histogram = new Array<number>(MAX_FPS + 1).fill(0)
    histogram[60] = 90
    histogram[20] = 10
    histogram[MAX_FPS] = 1
    const props: Props = {}
    addFrameProps(histogram, props)
    expect(props).toEqual({ fps_median: 60, fps_low: 20, fps_seconds: 101, fps_slow_seconds: 10 })
  })

  /* Scenario F3. */
  it("a session without a measured second sends no frame rate", () => {
    const props: Props = {}
    addFrameProps(new Array<number>(MAX_FPS + 1).fill(0), props)
    expect(props).toEqual({})
  })

  /* Scenario F1, F5. */
  it("session_end carries the frame rate of active seconds and the last quality level", () => {
    const r = rig()
    r.client.setQuality("High")
    playFrames(r, 3 * 60 + 1)
    r.client.quit()
    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).toMatchObject({ fps_median: 60, fps_seconds: 3, quality: "High" })
  })

  /* Scenario F4. */
  it("a recovered session sends the frame rate saved with it", () => {
    const r = rig()
    playFrames(r, 3 * 60 + 1)
    r.clock.advance(11_000)
    void r.client.tick()
    /* The tab is gone without a word: a later page ends its session. */
    const next = r.reopen()
    next.recover(new Set())
    next.quit()
    const recovered = r.transport.events().find((e) => e.name === "session_end" && (e.props as Props).reason === "recovered")!
    expect(recovered.props).toMatchObject({ fps_median: 60, cause: "unknown" })
  })

  /* Scenario F6. */
  it("frame counting off sends no frame rate", () => {
    const r = rig({ collectFps: false })
    playFrames(r, 3 * 60 + 1)
    r.client.quit()
    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).not.toHaveProperty("fps_median")
  })

  /* Scenario F1. */
  it("a loading second is left out", () => {
    const r = rig()
    r.client.setLoading(true)
    playFrames(r, 2 * 60 + 1)
    r.client.quit()
    const end = r.transport.events().find((e) => e.name === "session_end")!
    expect(end.props).not.toHaveProperty("fps_seconds")
  })
})
