// Where arrangements and blocks are kept. The page uses IndexedDB (src/ui/arrange-store-idb.ts); a PostgreSQL-backed
// store for a team would implement the same interface. A new store starts with the examples.
import type { Arrangement, Block } from "./blueprint.ts";
import { EXAMPLE_ARRANGEMENTS, EXAMPLE_BLOCKS } from "./examples.ts";

export interface ArrangeStore {
  /** Every arrangement and block; the examples when the store is new. */
  load(): Promise<{ arrangements: Arrangement[]; blocks: Block[] }>;
  putArrangement(arrangement: Arrangement): Promise<void>;
  removeArrangement(id: string): Promise<void>;
  putBlock(block: Block): Promise<void>;
  removeBlock(id: string): Promise<void>;
}

export function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** A store in memory, for tests and for browsers without IndexedDB. */
export class MemoryArrangeStore implements ArrangeStore {
  #arrangements = new Map<string, Arrangement>();
  #blocks = new Map<string, Block>();

  constructor(arrangements: readonly Arrangement[] = EXAMPLE_ARRANGEMENTS, blocks: readonly Block[] = EXAMPLE_BLOCKS) {
    for (const a of arrangements) this.#arrangements.set(a.id, copy(a));
    for (const b of blocks) this.#blocks.set(b.id, copy(b));
  }

  async load(): Promise<{ arrangements: Arrangement[]; blocks: Block[] }> {
    return { arrangements: [...this.#arrangements.values()].map(copy), blocks: [...this.#blocks.values()].map(copy) };
  }

  async putArrangement(arrangement: Arrangement): Promise<void> {
    this.#arrangements.set(arrangement.id, copy(arrangement));
  }

  async removeArrangement(id: string): Promise<void> {
    this.#arrangements.delete(id);
  }

  async putBlock(block: Block): Promise<void> {
    this.#blocks.set(block.id, copy(block));
  }

  async removeBlock(id: string): Promise<void> {
    this.#blocks.delete(id);
  }
}

/** An id from a name that is not used yet ("Leave request" → "leave-request", "leave-request-2"). */
export function newId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/^(\d)/, "a$1")
      .slice(0, 40) || "item";
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}
