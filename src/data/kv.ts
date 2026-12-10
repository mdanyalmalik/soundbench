/** Minimal async key-value store; IndexedDB in the browser, memory in tests. */
export interface KVStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export class MemoryKV implements KVStore {
  private m = new Map<string, unknown>();
  async get<T>(key: string) {
    return structuredClone(this.m.get(key)) as T | undefined;
  }
  async set(key: string, value: unknown) {
    this.m.set(key, structuredClone(value));
  }
}

export class IndexedDbKV implements KVStore {
  private db: Promise<IDBDatabase>;
  constructor(name = 'soundbench', private store = 'kv') {
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const req = fn(db.transaction(this.store, mode).objectStore(this.store));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  }
  get<T>(key: string) {
    return this.tx<T | undefined>('readonly', (s) => s.get(key));
  }
  async set(key: string, value: unknown) {
    await this.tx('readwrite', (s) => s.put(value, key));
  }
}
