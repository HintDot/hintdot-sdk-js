import { noLock, type SendLock } from "../core/dispatcher"

/*
 * Web Locks across the game's tabs on one site: one sender at a time, and a lock each tab holds while it lives,
 * so another tab can tell a session left by a closed tab from one still played. Without Web Locks (an old
 * browser) every tab sends: a batch may then go twice, and the server drops the repeat by event_id.
 */

interface LockManagerLike {
  request(name: string, options: { ifAvailable: boolean }, callback: (lock: unknown) => Promise<unknown>): Promise<unknown>
  request(name: string, callback: () => Promise<unknown>): Promise<unknown>
  query(): Promise<{ held?: { name?: string }[] }>
}

function manager(): LockManagerLike | null {
  const locks = typeof navigator === "object" ? (navigator as Navigator & { locks?: LockManagerLike }).locks : undefined
  return locks && typeof locks.request === "function" ? locks : null
}

/** A {@link SendLock} named `name`: a tab that finds it taken skips its attempt. */
export function sendLock(name: string): SendLock {
  const locks = manager()
  if (!locks) return noLock
  return async (send) => {
    let ran = false
    await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return
      ran = true
      await send()
    })
    return ran
  }
}

/**
 * Takes the lock `<prefix><tabId>` for the page's life, then resolves with the ids of every tab of the game
 * holding one, this one included. Null without Web Locks.
 */
export async function liveTabs(prefix: string, tabId: string): Promise<Set<string> | null> {
  const locks = manager()
  if (!locks) return null
  try {
    let taken!: () => void
    const held = new Promise<void>((resolve) => (taken = resolve))
    void locks.request(prefix + tabId, () => {
      taken()
      return new Promise(() => {})
    })
    await held
    const snapshot = await locks.query()
    const alive = new Set<string>()
    for (const lock of snapshot.held ?? []) {
      if (lock.name?.startsWith(prefix)) alive.add(lock.name.slice(prefix.length))
    }
    return alive
  } catch {
    return null
  }
}
