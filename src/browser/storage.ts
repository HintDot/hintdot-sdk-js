import type { KeyValueStore, Log } from "../core/host"
import { MemoryStore } from "../core/memoryStore"

/**
 * `localStorage` as the SDK's store: shared by the game's tabs on one site, kept across page loads. When it is
 * missing or refuses access (a sandboxed iframe, a browser setting) the SDK keeps everything in memory for
 * this page, and says so once.
 */
export function browserStore(log: Log): KeyValueStore {
  let storage: Storage
  try {
    storage = window.localStorage
    const probe = "hintdot.probe"
    storage.setItem(probe, "1")
    storage.removeItem(probe)
  } catch {
    log.warn("The browser's storage is not available: events are kept in memory and lost if this page closes before they are sent.")
    return new MemoryStore()
  }
  return new LocalStore(storage)
}

class LocalStore implements KeyValueStore {
  constructor(private readonly storage: Storage) {}

  get(key: string): string | null {
    try {
      return this.storage.getItem(key)
    } catch {
      return null
    }
  }

  set(key: string, value: string): boolean {
    try {
      this.storage.setItem(key, value)
      return true
    } catch {
      return false
    }
  }

  remove(key: string): void {
    try {
      this.storage.removeItem(key)
    } catch {
      /* Nothing to do: the key stays, and the next attempt tries again. */
    }
  }

  keys(prefix: string): string[] {
    const keys: string[] = []
    try {
      for (let i = 0; i < this.storage.length; i++) {
        const key = this.storage.key(i)
        if (key !== null && key.startsWith(prefix)) keys.push(key)
      }
    } catch {
      /* Unreadable storage holds nothing for the SDK. */
    }
    return keys
  }
}
