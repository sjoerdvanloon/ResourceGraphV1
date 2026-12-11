// Arrangements and blueprints: the recipe for the test data a suite needs before its tests run.
//
// An arrangement is described by a blueprint: a tree of nodes. A node is something the tests need (ten users, a team,
// twelve cases), with a kind, a count, a name pattern, what it needs first, how widely it is shared (per test, per
// suite, per pipeline), what to do when it is already there, and whether to delete it after the tests. An indented
// node needs the node above it. A block is a reusable subtree from the library; a node that names a block takes its
// fields and children, so changing the block changes every arrangement that uses it.
//
// This file has no imports: the arrange runner for test repos (recorder/arrange.ts) is built from it as it is.

export const ARRANGE_FORMAT = "resourcegraph.arrange";
export const ARRANGE_FORMAT_VERSION = 1;

export const REUSE_SCOPES = ["test", "suite", "pipeline"] as const;
export type Reuse = (typeof REUSE_SCOPES)[number];
export const IF_EXISTS = ["reuse", "skip", "new"] as const;
export type IfExists = (typeof IF_EXISTS)[number];
export const CLEANUPS = ["keep", "delete"] as const;
export type Cleanup = (typeof CLEANUPS)[number];

export const REUSE_LABELS: Record<Reuse, string> = { test: "Per test", suite: "Per suite", pipeline: "Per pipeline" };
export const IF_EXISTS_LABELS: Record<IfExists, string> = { reuse: "reuse by name", skip: "skip", new: "make new" };
export const CLEANUP_LABELS: Record<Cleanup, string> = { keep: "keep", delete: "delete" };

/** A kind of resource the test API can make, with its place in the steps view and a typical call time. */
export interface KindDef {
  kind: string;
  /** The collection its step sits in ("Users"). */
  collection: string;
  /** The call that makes it ("createUser"). */
  operation: string;
  /** A typical time for one call, used when there is no history yet. */
  latencyMs: number;
  /** The API can make several in one call. */
  batchable?: boolean;
}

/** The case-management test API that the examples and the simulator use. */
export const CASE_KINDS: readonly KindDef[] = [
  { kind: "User", collection: "Users", operation: "createUser", latencyMs: 380 },
  { kind: "Group", collection: "Groups & teams", operation: "createGroup", latencyMs: 400 },
  { kind: "Team", collection: "Groups & teams", operation: "createTeam", latencyMs: 450 },
  { kind: "Membership", collection: "Groups & teams", operation: "addMember", latencyMs: 300, batchable: true },
  { kind: "CaseType", collection: "Case types", operation: "createCaseType", latencyMs: 500 },
  { kind: "Permission", collection: "Case types", operation: "grantPermission", latencyMs: 300 },
  { kind: "Case", collection: "Cases", operation: "createCase", latencyMs: 820, batchable: true },
  { kind: "Actor", collection: "Cases", operation: "linkActor", latencyMs: 170 },
];

/** How long looking one item up by name takes when there is no history. */
export const LOOKUP_MS = 60;

/** One node of a blueprint, as stored. Only `id` and `label` are required; a node without a kind only groups others. */
export interface BlueprintNode {
  /** Unique in the arrangement; other nodes name it in `dependsOn`, and it is the default handle. */
  id: string;
  label: string;
  kind?: string;
  /** How many to make (default 1). */
  count?: number;
  /** Names: `{n}` 1, 2, 3; `{nn}` 01; `{nnn}` 001; `{parent}` the name of the item it belongs to. */
  pattern?: string;
  /** Other nodes it needs first, besides the node it is indented under. */
  dependsOn?: string[];
  reuse?: Reuse;
  ifExists?: IfExists;
  cleanup?: Cleanup;
  /** Where the tests find it: `users.reporter` gives `env.users.reporter`. Defaults to the id. */
  handle?: string;
  /** Takes the fields and children of this block from the library. */
  block?: string;
  /** Make this many in one call (when the API can). */
  batch?: number;
  /** Start each item as soon as the item it belongs to exists, rather than when all of them do. */
  startEach?: boolean;
  /** The calls' attributes, which the steps view can group by ({ caseType: "Leave request" }). */
  attrs?: Record<string, string>;
  /** A short note shown next to the label ("any of Ten users"). */
  note?: string;
  children?: BlueprintNode[];
}

/** A change to an arrangement, for the markers in Insights. */
export interface Revision {
  revision: number;
  at: string;
  note: string;
}

export interface Arrangement {
  id: string;
  name: string;
  suite: string;
  /** How many tests use it. */
  tests: number;
  description?: string;
  /** Calls at once (default 8). */
  concurrency?: number;
  /** Goes up by one with every saved change. */
  revision: number;
  changes?: Revision[];
  nodes: BlueprintNode[];
  updatedAt: string;
}

export interface Block {
  id: string;
  name: string;
  description: string;
  node: BlueprintNode;
  updatedAt: string;
}

/** The import and export file: arrangements and blocks, so they can live in a test repo. */
export interface ArrangeFile {
  format: typeof ARRANGE_FORMAT;
  version: typeof ARRANGE_FORMAT_VERSION;
  arrangements: Arrangement[];
  blocks: Block[];
}

/** A node after blocks are filled in, defaults applied and the tree flattened. */
export interface ResolvedNode {
  id: string;
  label: string;
  /** Undefined for a node that only groups others. */
  kind?: string;
  count: number;
  pattern: string;
  /** Every node it needs first: the node it is indented under (when that makes something) and `dependsOn`. */
  needs: string[];
  reuse: Reuse;
  ifExists: IfExists;
  cleanup: Cleanup;
  handle: string;
  batch: number;
  startEach: boolean;
  attrs: Record<string, string>;
  note?: string;
  /** The block it came from, when it did. */
  block?: string;
  /** Depth in the tree, for drawing. */
  depth: number;
  /** The node it is indented under. */
  parent?: string;
  /** 1 for nodes that need nothing; one more than the deepest node it needs. 0 for grouping nodes. */
  wave: number;
}

export interface Resolved {
  nodes: ResolvedNode[];
  byId: Map<string, ResolvedNode>;
  errors: string[];
  waves: number;
}

const MAX_COUNT = 10_000;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;
/** Placeholders that number items; the scope placeholders ({run}, {pipeline}, {suite}, {test}) only make names unique. */
const PLACEHOLDERS = ["n", "nn", "nnn", "parent"];
const SCOPE_PLACEHOLDERS = ["run", "pipeline", "suite", "test"];

/** Tags that make names unique when arrange runs happen at the same time in one test environment. */
export interface Naming {
  /** Per run: deterministic from the request id (`runTag`). Per-test items without a scope placeholder end in `-<run>`. */
  run: string;
  /** Per pipeline: shared items without a scope placeholder end in `-<pipeline>`. */
  pipeline?: string;
  suite?: string;
  test?: string;
}

/** A short tag that is the same for the same request id: FNV-1a, base 36, six characters. */
export function runTag(requestId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < requestId.length; i++) {
    h ^= requestId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(6, "0").slice(-6);
}

/** A tag safe in a name: lower case letters, digits and dashes, at most 24 characters. */
export function nameTag(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "x"
  );
}

/** Problems with a name pattern, or [] when it is fine. */
export function patternErrors(pattern: string, count: number): string[] {
  const errors: string[] = [];
  let depth = 0;
  for (const ch of pattern) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth < 0 || depth > 1) {
      errors.push("its braces do not match");
      return errors;
    }
  }
  if (depth !== 0) return ["its braces do not match"];
  const used = [...pattern.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
  for (const p of used)
    if (!PLACEHOLDERS.includes(p) && !SCOPE_PLACEHOLDERS.includes(p))
      errors.push(`{${p}} is not a placeholder; use {n}, {nn}, {nnn}, {parent}, {run}, {pipeline}, {suite} or {test}`);
  if (count > 1 && !used.some((p) => PLACEHOLDERS.includes(p))) errors.push("it gives every item the same name: add {n} or {parent}");
  return errors;
}

/** Item `index`'s name. Scope placeholders are left out (with the dash before them) when there is no naming. */
export function renderName(pattern: string, index: number, parentName = "", naming?: Naming): string {
  const n = index + 1;
  let name = pattern
    .replaceAll("{nnn}", String(n).padStart(3, "0"))
    .replaceAll("{nn}", String(n).padStart(2, "0"))
    .replaceAll("{n}", String(n))
    .replaceAll("{parent}", parentName);
  for (const p of SCOPE_PLACEHOLDERS) {
    const value = naming?.[p as keyof Naming];
    name = value ? name.replaceAll(`{${p}}`, nameTag(value)) : name.replace(new RegExp(`[-_ .]?\\{${p}\\}`, "g"), "");
  }
  return name.trim();
}

/**
 * The final name of an item when names must be unique: a per-test item gets the run's tag, a shared item the
 * pipeline's, unless its pattern already has a scope placeholder or is made from its parent's (unique) name.
 */
export function uniqueName(pattern: string, reuse: Reuse, index: number, parentName: string, naming: Naming): string {
  const name = renderName(pattern, index, parentName, naming);
  if (/\{(run|pipeline|suite|test|parent)\}/.test(pattern)) return name;
  if (reuse === "test") return `${name}-${nameTag(naming.run)}`;
  return naming.pipeline ? `${name}-${nameTag(naming.pipeline)}` : name;
}

function own<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value;
}

/**
 * Fills in blocks, applies defaults, flattens the tree and checks it: unknown kinds and blocks, duplicate ids, missing
 * dependencies, cycles and bad name patterns all come back as sentences in `errors`.
 */
export function resolve(arrangement: Pick<Arrangement, "nodes">, blocks: readonly Block[], kinds: readonly KindDef[] = CASE_KINDS): Resolved {
  const errors: string[] = [];
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const kindNames = new Set(kinds.map((k) => k.kind));
  const nodes: ResolvedNode[] = [];
  const byId = new Map<string, ResolvedNode>();

  const visit = (raw: BlueprintNode, depth: number, parent: ResolvedNode | undefined, inBlock: string | undefined): void => {
    let node = raw;
    let fromBlock = inBlock;
    const children = raw.children ?? [];
    let blockChildren: BlueprintNode[] = [];
    if (raw.block) {
      const block = blockById.get(raw.block);
      if (!block) {
        errors.push(`"${raw.label || raw.id}" uses the block "${raw.block}", which is not in the library`);
        return;
      }
      if (inBlock) {
        errors.push(`The block "${inBlock}" uses another block ("${raw.block}"); blocks cannot be nested`);
        return;
      }
      const base = block.node;
      const overrides = Object.fromEntries(Object.entries(raw).filter(([k, v]) => v !== undefined && k !== "children" && k !== "block"));
      node = { ...base, ...overrides };
      blockChildren = base.children ?? [];
      fromBlock = block.id;
    }
    const name = node.label || node.id;
    if (typeof node.id !== "string" || !ID_RE.test(node.id)) {
      errors.push(`"${name}" needs an id of letters, digits, - or _ that starts with a letter`);
      return;
    }
    if (byId.has(node.id)) {
      errors.push(`The id "${node.id}" is used twice; give one of them another id`);
      return;
    }
    if (node.kind !== undefined && !kindNames.has(node.kind))
      errors.push(`"${name}" has the unknown kind "${node.kind}"; known kinds are ${[...kindNames].join(", ")}`);
    const parentMakes = parent?.kind ? parent : undefined;
    // A child without a count makes one per item of the node it is indented under ("a reporter per case").
    const count = own(node.count, node.kind ? (parentMakes?.count ?? 1) : 0);
    if (!Number.isInteger(count) || count < 0 || count > MAX_COUNT) errors.push(`"${name}": how many must be a whole number from 0 to ${MAX_COUNT}`);
    const reuse = own(node.reuse, "test");
    if (!(REUSE_SCOPES as readonly string[]).includes(reuse)) errors.push(`"${name}": reuse must be one of ${REUSE_SCOPES.join(", ")}`);
    const ifExists = own(node.ifExists, reuse === "test" ? "new" : "reuse");
    if (!(IF_EXISTS as readonly string[]).includes(ifExists)) errors.push(`"${name}": if it exists must be one of ${IF_EXISTS.join(", ")}`);
    const cleanup = own(node.cleanup, reuse === "test" ? "delete" : "keep");
    if (!(CLEANUPS as readonly string[]).includes(cleanup)) errors.push(`"${name}": cleanup must be keep or delete`);
    const pattern = node.pattern?.trim() || (count > 1 ? (parentMakes && count === parentMakes.count ? `{parent} ${node.label}` : `${node.label} {nn}`) : node.label);
    if (node.kind) for (const e of patternErrors(pattern, count)) errors.push(`The name pattern "${pattern}" of "${name}": ${e}`);
    const batch = own(node.batch, 1);
    if (!Number.isInteger(batch) || batch < 1 || batch > 1000) errors.push(`"${name}": a batch must be from 1 to 1000`);
    const resolved: ResolvedNode = {
      id: node.id,
      label: node.label || node.id,
      kind: node.kind,
      count: node.kind ? count : 0,
      pattern,
      needs: [...(parentMakes ? [parentMakes.id] : []), ...(node.dependsOn ?? []).filter((d) => d !== parentMakes?.id)],
      reuse: reuse as Reuse,
      ifExists: ifExists as IfExists,
      cleanup: cleanup as Cleanup,
      handle: node.handle?.trim() || node.id,
      batch,
      startEach: node.startEach === true,
      attrs: { ...(node.attrs ?? {}) },
      note: node.note,
      block: fromBlock,
      depth,
      parent: parent?.id,
      wave: 0,
    };
    nodes.push(resolved);
    byId.set(resolved.id, resolved);
    // A block's own items belong to the block; items the arrangement adds under it do not.
    for (const child of blockChildren) visit(child, depth + 1, resolved, fromBlock);
    for (const child of children) visit(child, depth + 1, resolved, inBlock);
  };
  for (const node of arrangement.nodes) visit(node, 0, undefined, undefined);

  for (const n of nodes)
    for (const d of n.needs) {
      const dep = byId.get(d);
      if (!dep) errors.push(`"${n.label}" needs "${d}", which is not in this arrangement`);
      else if (!dep.kind) errors.push(`"${n.label}" needs "${dep.label}", which only groups other items`);
    }
  for (const n of nodes) n.needs = n.needs.filter((d) => byId.get(d)?.kind);

  // Waves: the longest chain of needs. A cycle is reported once, with its path.
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  let cycle: string[] | null = null;
  const wave = (id: string): number => {
    const n = byId.get(id)!;
    const s = state.get(id);
    if (s === 2) return n.wave;
    if (s === 1) {
      if (!cycle) cycle = [...stack.slice(stack.indexOf(id)), id];
      return 0;
    }
    state.set(id, 1);
    stack.push(id);
    let w = 0;
    for (const d of n.needs) w = Math.max(w, wave(d));
    stack.pop();
    state.set(id, 2);
    n.wave = n.kind ? w + 1 : 0;
    return n.wave;
  };
  for (const n of nodes) wave(n.id);
  if (cycle) errors.push(`A cycle: ${(cycle as string[]).map((id) => byId.get(id)?.label ?? id).join(" → ")}; something has to come first`);

  return { nodes, byId, errors, waves: Math.max(0, ...nodes.map((n) => n.wave)) };
}

/** One resource to arrange: item `index` of a node. */
export interface PlannedItem {
  /** `cases#3`: unique in the arrangement. */
  key: string;
  node: string;
  index: number;
  kind: string;
  name: string;
  /** The items it belongs to: for each node it needs, the matching item (item i, or i mod how many there are). */
  own: string[];
  /** What it waits for before it starts: its own items, or every item of the nodes it needs. */
  waitFor: string[];
  wave: number;
}

/** Which item of a node with `count` items belongs to item `index` of a node with `mine` items. */
export function matchIndex(index: number, mine: number, count: number): number {
  if (count <= 1) return 0;
  if (count === mine) return index;
  return index % count;
}

/** Every item to arrange, in an order where what an item needs comes before it. With `naming`, names are unique per run. */
export function expand(resolved: Resolved, naming?: Naming): PlannedItem[] {
  if (resolved.errors.length) return [];
  const items: PlannedItem[] = [];
  const byKey = new Map<string, PlannedItem>();
  const order = [...resolved.nodes].filter((n) => n.kind).sort((a, b) => a.wave - b.wave);
  for (const n of order) {
    for (let i = 0; i < n.count; i++) {
      const ownKeys = n.needs.map((d) => `${d}#${matchIndex(i, n.count, resolved.byId.get(d)!.count)}`).filter((k) => byKey.has(k));
      const all = n.startEach ? ownKeys : n.needs.flatMap((d) => Array.from({ length: resolved.byId.get(d)!.count }, (_, j) => `${d}#${j}`));
      const parentKey = n.parent ? ownKeys.find((k) => k.startsWith(`${n.parent}#`)) : ownKeys[0];
      const parentName = (parentKey ?? ownKeys[0]) ? (byKey.get((parentKey ?? ownKeys[0])!)?.name ?? "") : "";
      const item: PlannedItem = {
        key: `${n.id}#${i}`,
        node: n.id,
        index: i,
        kind: n.kind!,
        name: naming ? uniqueName(n.pattern, n.reuse, i, parentName, naming) : renderName(n.pattern, i, parentName),
        own: ownKeys,
        waitFor: all.filter((k) => byKey.has(k)),
        wave: n.wave,
      };
      items.push(item);
      byKey.set(item.key, item);
    }
  }
  return items;
}

/** What arranging does with one item. */
export type Action = "create" | "lookup" | "skip";

/** What already exists, as far as this arrange run can know: per scope, the names made earlier (by kind). */
export interface Existing {
  has(scope: Exclude<Reuse, "test">, kind: string, name: string): boolean;
}

/**
 * Per test: always made. Per suite or per pipeline, when the scope already has it: reuse by name looks it up (one call),
 * skip does nothing, make new makes another one.
 */
export function decide(node: ResolvedNode, item: PlannedItem, existing: Existing): Action {
  if (node.reuse === "test" || node.ifExists === "new") return "create";
  if (!existing.has(node.reuse, item.kind, item.name)) return "create";
  return node.ifExists === "skip" ? "skip" : "lookup";
}

/** What the tests get for one item. */
export interface Entity {
  id: string;
  name: string;
  kind: string;
  [key: string]: unknown;
}

/**
 * The object handed to the tests: every node under its handle (`users.reporter` → env.users.reporter), one item as an
 * object, several as an array. A handle inside an array's handle becomes a property of that array.
 */
export function buildHandles(resolved: Resolved, entities: ReadonlyMap<string, Entity>): Record<string, unknown> {
  const env: Record<string, unknown> = {};
  const sorted = [...resolved.nodes].filter((n) => n.kind).sort((a, b) => a.handle.split(".").length - b.handle.split(".").length);
  for (const n of sorted) {
    const list = Array.from({ length: n.count }, (_, i) => entities.get(`${n.id}#${i}`)).filter((e): e is Entity => !!e);
    const value: unknown = n.count === 1 ? list[0] : list;
    if (value === undefined) continue;
    const path = n.handle.split(".");
    let target: Record<string, unknown> = env;
    for (const part of path.slice(0, -1)) {
      const next = target[part];
      if (next && typeof next === "object") target = next as Record<string, unknown>;
      else {
        const made: Record<string, unknown> = {};
        target[part] = made;
        target = made;
      }
    }
    const last = path[path.length - 1];
    const existing = target[last];
    // A deeper handle may have made this object already: keep its properties.
    if (existing && typeof existing === "object" && value && typeof value === "object") target[last] = Object.assign(value, existing);
    else target[last] = value;
  }
  return env;
}

/** A JavaScript or C# member name for a handle part ("leave-request" → "leaveRequest" / "LeaveRequest"). */
export function memberName(part: string, pascal = false): string {
  const words = part.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join("");
  return pascal ? camel.charAt(0).toUpperCase() + camel.slice(1) : camel;
}

/** "In a test": how a test gets this node, in TypeScript and C#. */
export function codeSample(arrangement: Pick<Arrangement, "id">, node: Pick<ResolvedNode, "handle" | "label" | "count">, lang: "ts" | "cs"): string {
  const parts = node.handle.split(".");
  if (lang === "ts") {
    const path = `env.${parts.map((p) => memberName(p)).join(".")}`;
    const one = node.count > 1 ? `${path}[0]` : path;
    return [
      `const env = await arrange("${arrangement.id}");`,
      "",
      `// ${node.label}: ${path}${node.count > 1 ? ` (${node.count} items)` : ""}`,
      `const item = ${one};`,
      `expect(item.name).toBeTruthy();`,
    ].join("\n");
  }
  const path = `env.${parts.map((p) => memberName(p, true)).join(".")}`;
  const one = node.count > 1 ? `${path}[0]` : path;
  return [
    `var env = await Arrange.RunAsync("${arrangement.id}");`,
    "",
    `// ${node.label}: ${path}${node.count > 1 ? ` (${node.count} items)` : ""}`,
    `var item = ${one};`,
    `Assert.NotEmpty(item.Name);`,
  ].join("\n");
}

/** Checks an imported file and returns its arrangements and blocks, or the reasons it cannot be read. */
export function parseArrangeFile(input: unknown): { ok: true; file: ArrangeFile } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "The file must hold one JSON object." };
  const o = input as Record<string, unknown>;
  if (o.format !== ARRANGE_FORMAT) return { ok: false, error: `This is not an arrangements file (format "${ARRANGE_FORMAT}").` };
  if (o.version !== ARRANGE_FORMAT_VERSION) return { ok: false, error: `Version ${String(o.version)} is not supported; this page reads version ${ARRANGE_FORMAT_VERSION}.` };
  const arrangements = Array.isArray(o.arrangements) ? o.arrangements : [];
  const blocks = Array.isArray(o.blocks) ? o.blocks : [];
  const now = new Date().toISOString();
  const text = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
  const node = (v: unknown, depth: number): BlueprintNode | null => {
    if (!v || typeof v !== "object" || depth > 12) return null;
    const n = v as Record<string, unknown>;
    if (typeof n.id !== "string" || typeof n.label !== "string") return null;
    const out: BlueprintNode = { id: n.id.slice(0, 60), label: n.label.slice(0, 120) };
    if (typeof n.kind === "string") out.kind = n.kind.slice(0, 60);
    if (typeof n.count === "number") out.count = n.count;
    if (typeof n.pattern === "string") out.pattern = n.pattern.slice(0, 120);
    if (Array.isArray(n.dependsOn)) out.dependsOn = n.dependsOn.filter((d): d is string => typeof d === "string").slice(0, 50);
    for (const key of ["reuse", "ifExists", "cleanup", "handle", "block", "note"] as const) if (typeof n[key] === "string") (out as unknown as Record<string, unknown>)[key] = (n[key] as string).slice(0, 120);
    if (typeof n.batch === "number") out.batch = n.batch;
    if (n.startEach === true) out.startEach = true;
    if (n.attrs && typeof n.attrs === "object" && !Array.isArray(n.attrs))
      out.attrs = Object.fromEntries(Object.entries(n.attrs as Record<string, unknown>).filter(([, x]) => typeof x === "string").slice(0, 20)) as Record<string, string>;
    if (Array.isArray(n.children)) out.children = n.children.map((c) => node(c, depth + 1)).filter((c): c is BlueprintNode => !!c);
    return out;
  };
  const file: ArrangeFile = {
    format: ARRANGE_FORMAT,
    version: ARRANGE_FORMAT_VERSION,
    arrangements: arrangements
      .filter((a): a is Record<string, unknown> => !!a && typeof a === "object" && typeof (a as Record<string, unknown>).id === "string")
      .map((a) => ({
        id: text(a.id, 60),
        name: text(a.name, 120) || text(a.id, 60),
        suite: text(a.suite, 60) || "Unsorted",
        tests: typeof a.tests === "number" && a.tests >= 0 ? Math.floor(a.tests) : 0,
        description: text(a.description, 300) || undefined,
        concurrency: typeof a.concurrency === "number" && a.concurrency >= 1 ? Math.floor(a.concurrency) : undefined,
        revision: typeof a.revision === "number" ? Math.floor(a.revision) : 1,
        changes: Array.isArray(a.changes)
          ? (a.changes as Record<string, unknown>[]).filter((c) => c && typeof c.revision === "number").map((c) => ({ revision: c.revision as number, at: text(c.at, 40), note: text(c.note, 120) }))
          : undefined,
        nodes: (Array.isArray(a.nodes) ? a.nodes : []).map((n) => node(n, 0)).filter((n): n is BlueprintNode => !!n),
        updatedAt: text(a.updatedAt, 40) || now,
      })),
    blocks: blocks
      .filter((b): b is Record<string, unknown> => !!b && typeof b === "object" && typeof (b as Record<string, unknown>).id === "string")
      .map((b) => ({ id: text(b.id, 60), name: text(b.name, 120) || text(b.id, 60), description: text(b.description, 300), node: node(b.node, 0)!, updatedAt: text(b.updatedAt, 40) || now }))
      .filter((b) => !!b.node),
  };
  if (!file.arrangements.length && !file.blocks.length) return { ok: false, error: "The file has no arrangements or blocks." };
  return { ok: true, file };
}

export function toArrangeFile(arrangements: readonly Arrangement[], blocks: readonly Block[]): ArrangeFile {
  return { format: ARRANGE_FORMAT, version: ARRANGE_FORMAT_VERSION, arrangements: [...arrangements], blocks: [...blocks] };
}
