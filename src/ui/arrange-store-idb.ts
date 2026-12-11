// ArrangeStore on IndexedDB: database "resourcegraph-arrange" with "arrangements" and "blocks" (key: id). A new
// database starts with the examples. Everything stays in this browser.
import type { Arrangement, Block } from "../core/arrange/blueprint.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "../core/arrange/examples.ts";
import { copy, type ArrangeStore } from "../core/arrange/store.ts";

const DB_NAME = "resourcegraph-arrange";
const DB_VERSION = 1;

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class IndexedDbArrangeStore implements ArrangeStore {
  #db: Promise<IDBDatabase> | null = null;

  static available(): boolean {
    return typeof indexedDB !== "undefined";
  }

  #open(): Promise<IDBDatabase> {
    this.#db ??= new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      let fresh = false;
      open.onupgradeneeded = () => {
        fresh = true;
        open.result.createObjectStore("arrangements", { keyPath: "id" });
        open.result.createObjectStore("blocks", { keyPath: "id" });
      };
      open.onsuccess = async () => {
        const db = open.result;
        if (fresh) {
          const tx = db.transaction(["arrangements", "blocks"], "readwrite");
          for (const a of EXAMPLE_ARRANGEMENTS) tx.objectStore("arrangements").put(copy(a));
          for (const b of EXAMPLE_BLOCKS) tx.objectStore("blocks").put(copy(b));
          await done(tx).catch(reject);
        }
        resolve(db);
      };
      open.onerror = () => reject(open.error ?? new Error("IndexedDB could not be opened"));
    });
    return this.#db;
  }

  async load(): Promise<{ arrangements: Arrangement[]; blocks: Block[] }> {
    const db = await this.#open();
    const tx = db.transaction(["arrangements", "blocks"], "readonly");
    const [arrangements, blocks] = await Promise.all([
      request(tx.objectStore("arrangements").getAll() as IDBRequest<Arrangement[]>),
      request(tx.objectStore("blocks").getAll() as IDBRequest<Block[]>),
    ]);
    return { arrangements, blocks };
  }

  async #put(store: string, value: unknown): Promise<void> {
    const db = await this.#open();
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(copy(value));
    await done(tx);
  }

  async #remove(store: string, id: string): Promise<void> {
    const db = await this.#open();
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(id);
    await done(tx);
  }

  putArrangement(arrangement: Arrangement): Promise<void> {
    return this.#put("arrangements", arrangement);
  }

  removeArrangement(id: string): Promise<void> {
    return this.#remove("arrangements", id);
  }

  putBlock(block: Block): Promise<void> {
    return this.#put("blocks", block);
  }

  removeBlock(id: string): Promise<void> {
    return this.#remove("blocks", id);
  }
}
