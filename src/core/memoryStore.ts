import type { KeyValueStore } from "./host"

/**
 * A {@link KeyValueStore} in memory: what the SDK uses when the browser's storage is switched off (a sandboxed
 * iframe, a privacy setting), so the page still sends what it collects. Lost with the page.
 */
export class MemoryStore implements KeyValueStore {
  private readonly values = new Map<string, string>()

  get(key: string): string | null {
    return this.values.get(key) ?? null
  }

  set(key: string, value: string): boolean {
    this.values.set(key, value)
    return true
  }

  remove(key: string): void {
    this.values.delete(key)
  }

  keys(prefix: string): string[] {
    return [...this.values.keys()].filter((key) => key.startsWith(prefix))
  }
}
