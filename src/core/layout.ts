// Incremental placement: every resource gets its position once, when it is discovered, and keeps it.
// A force layout would keep moving the whole picture as thousands of nodes arrive; this one never moves a node,
// so the graph grows outward like a tree and stays readable while it builds. It is deterministic: the same events in
// the same order give the same picture, which keeps replay and scrubbing calm.
//
// - Roots (resources without a parent) sit on a golden-angle spiral around the origin.
// - A child sits in a cone that points away from its parent's own parent, on rings that fill from the middle out.
//   Rings get more slots the further out they are; distances shrink with depth so deep subtrees stay compact.
// Pure TypeScript, no DOM.

export interface Point {
  x: number;
  y: number;
}

interface Place extends Point {
  /** Direction (radians) from this node's parent to this node; children fan out around it. */
  dir: number;
  depth: number;
  children: number;
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const ROOT_SPACING = 2400;
const BASE_DISTANCE = 300;
const DEPTH_DECAY = 0.74;
const MIN_DISTANCE = 40;
const CHILD_CONE = Math.PI * 0.8;
const RING_STEP = 0.55;

export class IncrementalLayout {
  #places = new Map<string, Place>();
  #roots = 0;

  get size(): number {
    return this.#places.size;
  }

  get(id: string): Point | undefined {
    const p = this.#places.get(id);
    return p ? { x: p.x, y: p.y } : undefined;
  }

  has(id: string): boolean {
    return this.#places.has(id);
  }

  /** Places `id` (once) next to `parentId`, or as a new root when the parent is unknown or not given. */
  place(id: string, parentId?: string): Point {
    const existing = this.#places.get(id);
    if (existing) return { x: existing.x, y: existing.y };
    const parent = parentId === undefined ? undefined : this.#places.get(parentId);
    const place = parent ? this.#child(parent) : this.#root();
    this.#places.set(id, place);
    return { x: place.x, y: place.y };
  }

  reset(): void {
    this.#places.clear();
    this.#roots = 0;
  }

  #root(): Place {
    const k = this.#roots++;
    const r = k === 0 ? 0 : ROOT_SPACING * Math.sqrt(k);
    const angle = k * GOLDEN_ANGLE;
    return { x: r * Math.cos(angle), y: r * Math.sin(angle), dir: angle, depth: 0, children: 0 };
  }

  #child(parent: Place): Place {
    const index = parent.children++;
    const isRoot = parent.depth === 0;
    const cone = isRoot ? Math.PI * 2 : CHILD_CONE;
    // Ring k holds `first + k * grow` slots; find the ring and the slot of this child.
    const first = isRoot ? 8 : 5;
    const grow = isRoot ? 6 : 3;
    let ring = 0;
    let start = 0;
    let slots = first;
    while (index >= start + slots) {
      start += slots;
      ring++;
      slots = first + ring * grow;
    }
    const slot = index - start;
    let offset: number;
    if (isRoot) {
      // A full circle, by the golden angle: any number of children (5 or 500) spreads all the way round.
      offset = index * GOLDEN_ANGLE;
    } else {
      // A cone: fill from the middle out (0, +1, -1, +2, -2, ...).
      const step = cone / slots;
      const k = Math.ceil(slot / 2);
      const side = slot % 2 === 1 ? 1 : -1;
      offset = slot === 0 ? 0 : side * k * step + (ring % 2) * step * 0.5;
    }
    const dir = parent.dir + offset;
    const distance = Math.max(MIN_DISTANCE, BASE_DISTANCE * Math.pow(DEPTH_DECAY, parent.depth)) * (1 + ring * RING_STEP);
    return {
      x: parent.x + distance * Math.cos(dir),
      y: parent.y + distance * Math.sin(dir),
      dir,
      depth: parent.depth + 1,
      children: 0,
    };
  }
}
