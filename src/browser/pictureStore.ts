import type { PictureStore, StoredPicture } from "../core/host"

const STORE = "screenshots"

/**
 * IndexedDB as the place feedback screenshots wait for their upload: one database per API key (`name`), shared by
 * the game's tabs, kept across page loads. Null where the browser has no IndexedDB: pictures then wait in memory.
 * A database that cannot be opened (a private window in some browsers, storage switched off) answers every call
 * as empty, so pictures wait in memory there too.
 */
export function browserPictures(name: string): PictureStore | null {
  let factory: IDBFactory
  try {
    if (typeof indexedDB !== "object" || indexedDB === null) return null
    factory = indexedDB
  } catch {
    /* Reading indexedDB itself throws in a sandboxed iframe without storage. */
    return null
  }
  return new IndexedPictures(factory, name)
}

class IndexedPictures implements PictureStore {
  private db: Promise<IDBDatabase | null> | null = null

  constructor(private readonly factory: IDBFactory, private readonly name: string) {}

  async put(id: string, picture: StoredPicture): Promise<boolean> {
    return (await this.request("readwrite", (store) => store.put({ jpeg: picture.jpeg, ready: picture.ready }, id))) !== undefined
  }

  async get(id: string): Promise<StoredPicture | null> {
    const value: unknown = await this.request("readonly", (store) => store.get(id))
    if (!value || typeof value !== "object") return null
    const { jpeg, ready } = value as { jpeg?: unknown; ready?: unknown }
    return jpeg instanceof Uint8Array ? { jpeg, ready: ready === true } : null
  }

  async remove(id: string): Promise<void> {
    await this.request("readwrite", (store) => store.delete(id))
  }

  async ids(): Promise<string[]> {
    const keys: unknown = await this.request("readonly", (store) => store.getAllKeys())
    return Array.isArray(keys) ? keys.filter((key): key is string => typeof key === "string") : []
  }

  /* Runs one request in its own transaction. Resolves with its result, undefined when anything failed. */
  private async request(mode: IDBTransactionMode, make: (store: IDBObjectStore) => IDBRequest): Promise<unknown> {
    const db = await this.open()
    if (!db) return undefined
    return new Promise((resolve) => {
      try {
        const transaction = db.transaction(STORE, mode)
        const request = make(transaction.objectStore(STORE))
        /* A write counts once it is committed, not when its request succeeds. */
        transaction.oncomplete = () => resolve(request.result ?? null)
        transaction.onerror = () => resolve(undefined)
        transaction.onabort = () => resolve(undefined)
      } catch {
        resolve(undefined)
      }
    })
  }

  private open(): Promise<IDBDatabase | null> {
    this.db ??= new Promise((resolve) => {
      try {
        const request = this.factory.open(this.name, 1)
        request.onupgradeneeded = () => request.result.createObjectStore(STORE)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => resolve(null)
        request.onblocked = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    return this.db
  }
}
