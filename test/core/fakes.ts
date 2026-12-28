import { HintDotClient } from "../../src/core/client"
import type { ClientConfig, ClientHost } from "../../src/core/config"
import { noLock, type SendLock } from "../../src/core/dispatcher"
import type { FileStore, HttpResult, KeyValueStore, Log, StoredFile, Transport } from "../../src/core/host"
import { browserGzip } from "../../src/browser/gzip"

/** A clock the test moves by hand. Starts on a Wednesday, 2026-12-09 12:00 UTC. */
export class FakeClock {
  time = Date.UTC(2026, 11, 9, 12, 0, 0)
  now = () => this.time
  advance(ms: number): void {
    this.time += ms
  }
}

/** A store in memory whose writes the test can make fail, as a full `localStorage`. */
export class FakeStore implements KeyValueStore {
  readonly values = new Map<string, string>()
  failWrites: (key: string, value: string) => boolean = () => false

  get(key: string): string | null {
    return this.values.get(key) ?? null
  }
  set(key: string, value: string): boolean {
    if (this.failWrites(key, value)) return false
    this.values.set(key, value)
    return true
  }
  remove(key: string): void {
    this.values.delete(key)
  }
  keys(prefix: string): string[] {
    return [...this.values.keys()].filter((key) => key.startsWith(prefix))
  }
  /** The keys of the queue's stored batches. */
  batches(): string[] {
    return [...this.values.keys()].filter((key) => key.includes(".q.")).sort()
  }
  /** The events stored in the queue, parsed, oldest batch first. */
  queued(): Record<string, unknown>[] {
    return this.batches().flatMap((key) => this.values.get(key)!.split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>))
  }
}

/** A file store in memory whose writes the test can make fail, as a full IndexedDB. */
export class FakePictures implements FileStore {
  readonly values = new Map<string, StoredFile>()
  failWrites = false

  async put(id: string, file: StoredFile): Promise<boolean> {
    if (this.failWrites) return false
    this.values.set(id, { ...file })
    return true
  }
  async get(id: string): Promise<StoredFile | null> {
    return this.values.get(id) ?? null
  }
  async remove(id: string): Promise<void> {
    this.values.delete(id)
  }
  async ids(): Promise<string[]> {
    return [...this.values.keys()]
  }
}

/** A transport that answers from a script and keeps every request. */
export class FakeTransport implements Transport {
  readonly requests: { url: string; body: Record<string, unknown> }[] = []
  answers: HttpResult[] = []
  fallback: HttpResult = { status: 202 }
  /** Every screenshot posted, in order. */
  readonly jpegs: { url: string; apiKey: string; jpeg: Uint8Array }[] = []
  jpegAnswers: HttpResult[] = []
  jpegFallback: HttpResult = { status: 201 }
  /* When set, answers a file by its URL before jpegAnswers; undefined falls through to them. */
  fileAnswer?: (url: string) => HttpResult | Promise<HttpResult> | undefined
  /* Absent unless a test gives it one: see withBeacon. */
  beacon?: (url: string, body: string) => boolean
  /* Absent unless a test gives it one: the room left of the browser's 64 KB. */
  beaconRoom?: () => number
  /* When set, a request waits for the test to call release(). */
  hold = false
  private waiting: (() => void)[] = []

  async post(url: string, body: string): Promise<HttpResult> {
    this.requests.push({ url, body: JSON.parse(body) as Record<string, unknown> })
    if (this.hold) await new Promise<void>((resolve) => this.waiting.push(resolve))
    return this.answers.shift() ?? this.fallback
  }

  /** Every file posted, its type and headers too. */
  readonly files: { url: string; contentType: string; headers: Record<string, string> | null; body: Uint8Array }[] = []

  async postFile(url: string, apiKey: string, contentType: string, headers: Record<string, string> | null,
    body: Uint8Array): Promise<HttpResult> {
    this.files.push({ url, contentType, headers, body })
    if (contentType === "image/jpeg") this.jpegs.push({ url, apiKey, jpeg: body })
    const scripted = this.fileAnswer?.(url)
    if (scripted !== undefined) return scripted
    return this.jpegAnswers.shift() ?? this.jpegFallback
  }

  release(): void {
    const waiting = this.waiting
    this.waiting = []
    for (const resolve of waiting) resolve()
  }

  /** Every event sent, in order. */
  events(): Record<string, unknown>[] {
    return this.requests.flatMap((request) => request.body.events as Record<string, unknown>[])
  }

  names(): string[] {
    return this.events().map((event) => event.name as string)
  }
}

/**
 * Gives `transport` a beacon, as `sendBeacon`: one the browser takes, or with `takes` false one it refuses
 * (the body is over its limit). Returns the bodies handed to it.
 */
export function withBeacon(transport: Transport, takes = true): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = []
  transport.beacon = (_url: string, body: string) => {
    bodies.push(JSON.parse(body) as Record<string, unknown>)
    return takes
  }
  return bodies
}

/** A log that keeps what it is told. */
export class TestLog implements Log {
  readonly warnings: string[] = []
  readonly infos: string[] = []
  warn(message: string): void {
    this.warnings.push(message)
  }
  info(message: string): void {
    this.infos.push(message)
  }
}

/** A repeatable random source. */
export function seeded(seed = 1): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

export interface Rig {
  clock: FakeClock
  store: FakeStore
  pictures: FakePictures
  transport: FakeTransport
  log: TestLog
  client: HintDotClient
  host: ClientHost
  config: ClientConfig
  online: { value: boolean }
  /** A new client on the same store, clock and transport: the next page load, or another tab. */
  reopen(overrides?: Partial<ClientConfig>, tabId?: string): HintDotClient
}

export const BASE_CONFIG: ClientConfig = {
  apiKey: "hd_test",
  endpoint: "https://api.example.test/",
  mode: "anonymous",
  appVersion: "1.0.0",
  build: "",
  platform: "web",
  sdk: "js/0.0.0-test",
  engine: "",
  engineVersion: "",
  debug: false,
  reportLevel: "warnings",
  verboseLog: false,
  collectFps: true,
  collectStartup: true,
  maxFeedbackFilesMb: 200,
}

let tabs = 0

/** A client on fakes. Not started unless `start` is true. */
export function rig(overrides: Partial<ClientConfig> = {}, options: { start?: boolean; lock?: SendLock } = {}): Rig {
  const clock = new FakeClock()
  const store = new FakeStore()
  const pictures = new FakePictures()
  const transport = new FakeTransport()
  const log = new TestLog()
  const online = { value: true }
  const config: ClientConfig = { ...BASE_CONFIG, ...overrides }
  const makeHost = (tabId: string): ClientHost => ({
    clock,
    transport,
    store,
    files: pictures,
    gzip: browserGzip(),
    log,
    random: seeded(++tabs),
    isOnline: () => online.value,
    lock: options.lock ?? noLock,
    pageUrl: () => "https://game.example.test/index.html",
    deviceProps: () => ({ cpu_cores: 8, screen: "1920x1080" }),
    tabId,
  })
  const host = makeHost(`tab-${++tabs}`)
  const client = new HintDotClient(config, host)
  if (options.start !== false) client.start()
  return {
    clock, store, pictures, transport, log, client, host, config, online,
    reopen(more = {}, tabId = `tab-${++tabs}`) {
      const next = new HintDotClient({ ...config, ...more }, makeHost(tabId))
      next.start()
      return next
    },
  }
}

/** Sends what is queued now: a flush and a tick. */
export async function sendNow(client: HintDotClient): Promise<void> {
  client.flush()
  await client.tick()
}
