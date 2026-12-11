// Editing a blueprint: the rows of the tree as the Blueprint page shows them (with the blocks' own items filled in),
// and add, remove, indent, outdent and change, on the arrangement's own nodes or a block's. Pure: every function
// changes the arrangement or block it is given.
import type { Arrangement, Block, BlueprintNode } from "./blueprint.ts";

export interface TreeRow {
  node: BlueprintNode;
  depth: number;
  /** The block that owns this node's definition: changing it changes every arrangement that uses the block. */
  block?: Block;
  /** The node refers to a block (its fields are the block's unless set here). */
  ref?: Block;
}

/** The tree in order, the blocks' items under the nodes that use them. */
export function treeRows(arrangement: Pick<Arrangement, "nodes">, blocks: readonly Block[]): TreeRow[] {
  const rows: TreeRow[] = [];
  const walk = (nodes: readonly BlueprintNode[], depth: number, owner: Block | undefined): void => {
    for (const node of nodes) {
      const ref = node.block ? blocks.find((b) => b.id === node.block) : undefined;
      rows.push({ node, depth, block: owner, ref });
      if (ref && !owner) walk(ref.node.children ?? [], depth + 1, ref);
      walk(node.children ?? [], depth + 1, owner);
    }
  };
  walk(arrangement.nodes, 0, undefined);
  return rows;
}

interface Place {
  list: BlueprintNode[];
  index: number;
  parent?: BlueprintNode;
}

/** Where a node with this id is in a tree. */
export function findPlace(nodes: BlueprintNode[], id: string, parent?: BlueprintNode): Place | undefined {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i].id === id) return { list: nodes, index: i, parent };
    const inner = findPlace(nodes[i].children ?? [], id, nodes[i]);
    if (inner) return inner;
  }
  return undefined;
}

/** Every id in the arrangement, the blocks' items included. */
export function allIds(arrangement: Pick<Arrangement, "nodes">, blocks: readonly Block[]): string[] {
  return treeRows(arrangement, blocks).map((r) => r.node.id);
}

/** Adds `node` as the last child of `parentId`, or at the end of the top level. */
export function addNode(nodes: BlueprintNode[], node: BlueprintNode, parentId?: string): boolean {
  if (!parentId) {
    nodes.push(node);
    return true;
  }
  const place = findPlace(nodes, parentId);
  if (!place) return false;
  const parent = place.list[place.index];
  (parent.children ??= []).push(node);
  return true;
}

export function removeNode(nodes: BlueprintNode[], id: string): BlueprintNode | undefined {
  const place = findPlace(nodes, id);
  if (!place) return undefined;
  const [removed] = place.list.splice(place.index, 1);
  if (place.parent && !place.parent.children?.length) delete place.parent.children;
  return removed;
}

/** Moves a node into the node above it (as its last child): it then needs that node. */
export function indentNode(nodes: BlueprintNode[], id: string): boolean {
  const place = findPlace(nodes, id);
  if (!place || place.index === 0) return false;
  const [node] = place.list.splice(place.index, 1);
  (place.list[place.index - 1].children ??= []).push(node);
  return true;
}

/** Moves a node out of the node it is indented under, to just after it. */
export function outdentNode(nodes: BlueprintNode[], id: string): boolean {
  const place = findPlace(nodes, id);
  if (!place?.parent) return false;
  const parentPlace = findPlace(nodes, place.parent.id)!;
  const [node] = place.list.splice(place.index, 1);
  if (!place.parent.children?.length) delete place.parent.children;
  parentPlace.list.splice(parentPlace.index + 1, 0, node);
  return true;
}

/** Moves a node up or down among its siblings. */
export function moveNode(nodes: BlueprintNode[], id: string, by: -1 | 1): boolean {
  const place = findPlace(nodes, id);
  if (!place) return false;
  const to = place.index + by;
  if (to < 0 || to >= place.list.length) return false;
  const [node] = place.list.splice(place.index, 1);
  place.list.splice(to, 0, node);
  return true;
}

/** Sets fields of a node; `undefined` removes a field (so a block's value applies again). */
export function updateNode(node: BlueprintNode, patch: Partial<BlueprintNode>): void {
  for (const [key, value] of Object.entries(patch) as [keyof BlueprintNode, unknown][]) {
    if (value === undefined || value === "" || (Array.isArray(value) && !value.length)) delete node[key];
    else (node as unknown as Record<string, unknown>)[key] = value;
  }
}

/**
 * Records a change. The first change after a run raises the revision (a marker in Insights); later changes before the
 * next run add to its note.
 */
export function noteChange(arrangement: Arrangement, lastRunRevision: number | undefined, note: string, at = new Date().toISOString()): void {
  const changes = (arrangement.changes ??= []);
  const pending = lastRunRevision === undefined ? changes.length > 0 && changes[changes.length - 1].revision === arrangement.revision : lastRunRevision < arrangement.revision;
  if (pending && changes.length && changes[changes.length - 1].revision === arrangement.revision) {
    const last = changes[changes.length - 1];
    if (!last.note.includes(note)) last.note = `${last.note}; ${note}`.slice(0, 120);
    last.at = at;
    return;
  }
  arrangement.revision++;
  changes.push({ revision: arrangement.revision, at, note: note.slice(0, 120) });
}

/** Arrangements that use a block. */
export function usersOf(blockId: string, arrangements: readonly Arrangement[]): Arrangement[] {
  const uses = (nodes: readonly BlueprintNode[]): boolean => nodes.some((n) => n.block === blockId || uses(n.children ?? []));
  return arrangements.filter((a) => uses(a.nodes));
}
