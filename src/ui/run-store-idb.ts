// RunStore on the browser's IndexedDB: database "resourcegraph", two object stores so listing never loads events:
//   runs   (key: id) — RunMeta: name, date, source, scenario, settings, summary, event count
//   events (key: id) — { id, events } with the run's event list
// Everything stays in this browser. A PostgreSQL-backed store would implement the same interface (see AGENTS.md).
import { cleanName, metaOf, newestFirst, type RunMeta, type RunStore, type StoredRun } from "../core/runs.ts";

const DB_NAME = "resourcegraph";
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

export class IndexedDbRunStore implements RunStore {
  #db: Promise<IDBDatabase> | null = null;

  static available(): boolean {
    return typeof indexedDB !== "undefined";
  }

  #open(): Promise<IDBDatabase> {
    this.#db ??= new Promise((resolve, reject) => {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("runs")) db.createObjectStore("runs", { keyPath: "id" });
        if (!db.objectStoreNames.contains("events")) db.createObjectStore("events", { keyPath: "id" });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error ?? new Error("IndexedDB could not be opened"));
    });
    return this.#db;
  }

  async list(): Promise<RunMeta[]> {
    const db = await this.#open();
    const all = await request(db.transaction("runs").objectStore("runs").getAll());
    return (all as RunMeta[]).sort(newestFirst);
  }

  async get(id: string): Promise<StoredRun | undefined> {
    const db = await this.#open();
    const tx = db.transaction(["runs", "events"]);
    const [meta, events] = await Promise.all([
      request(tx.objectStore("runs").get(id)) as Promise<RunMeta | undefined>,
      request(tx.objectStore("events").get(id)) as Promise<{ events: StoredRun["events"] } | undefined>,
    ]);
    return meta ? { ...meta, events: events?.events ?? [] } : undefined;
  }

  async put(run: StoredRun): Promise<void> {
    const db = await this.#open();
    const tx = db.transaction(["runs", "events"], "readwrite");
    tx.objectStore("runs").put(metaOf(run));
    tx.objectStore("events").put({ id: run.id, events: run.events });
    await done(tx);
  }

  async rename(id: string, name: string): Promise<void> {
    const db = await this.#open();
    const tx = db.transaction("runs", "readwrite");
    const store = tx.objectStore("runs");
    const meta = (await request(store.get(id))) as RunMeta | undefined;
    if (meta) store.put({ ...meta, name: cleanName(name, meta.name) });
    await done(tx);
  }

  async remove(id: string): Promise<void> {
    const db = await this.#open();
    const tx = db.transaction(["runs", "events"], "readwrite");
    tx.objectStore("runs").delete(id);
    tx.objectStore("events").delete(id);
    await done(tx);
  }
}
