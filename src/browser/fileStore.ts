import type { FileStore, StoredFile } from "../core/host"

const STORE = "screenshots"

/**
 * IndexedDB as the place the files of feedback messages wait for their upload: one database per API key (`name`),
 * shared by the game's tabs, kept across page loads. Null where the browser has no IndexedDB: files then wait in
 * memory. A database that cannot be opened (a private window in some browsers, storage switched off) answers every
 * call as empty, so files wait in memory there too.
 */
export function browserFiles(name: string): FileStore | null {
  let factory: IDBFactory
  try {
    if (typeof indexedDB !== "object" || indexedDB === null) return null
    factory = indexedDB
  } catch {
    /* Reading indexedDB itself throws in a sandboxed iframe without storage. */
    return null
  }
  return new IndexedFiles(factory, name)
}

class IndexedFiles implements FileStore {
  private db: Promise<IDBDatabase | null> | null = null

  constructor(private readonly factory: IDBFactory, private readonly name: string) {}

  async put(id: string, file: StoredFile): Promise<boolean> {
    return (await this.request("readwrite", (store) => store.put({ ...file }, id))) !== undefined
  }

  /* A picture an earlier version kept has its bytes under `jpeg`. */
  async get(id: string): Promise<StoredFile | null> {
    const value: unknown = await this.request("readonly", (store) => store.get(id))
    if (!value || typeof value !== "object") return null
    const { bytes, jpeg, ready, name, savedAt } = value as Record<string, unknown>
    const data = bytes instanceof Uint8Array ? bytes : jpeg instanceof Uint8Array ? jpeg : null
    if (!data) return null
    const file: StoredFile = { bytes: data, ready: ready === true }
    if (typeof name === "string") file.name = name
    if (typeof savedAt === "number") file.savedAt = savedAt
    return file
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
