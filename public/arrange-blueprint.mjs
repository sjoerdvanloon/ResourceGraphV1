// Generated from src/core/arrange/blueprint.ts by `npm run recorder`; do not edit.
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

export const REUSE_SCOPES = ["test", "suite", "pipeline"]         ;

export const IF_EXISTS = ["reuse", "skip", "new"]         ;

export const CLEANUPS = ["keep", "delete"]         ;

export const REUSE_LABELS                        = { test: "Per test", suite: "Per suite", pipeline: "Per pipeline" };
export const IF_EXISTS_LABELS                           = { reuse: "reuse by name", skip: "skip", new: "make new" };
export const CLEANUP_LABELS                          = { keep: "keep", delete: "delete" };

/** A kind of resource the test API can make, with its place in the steps view and a typical call time. */

/** The case-management test API that the examples and the simulator use. */
export const CASE_KINDS                     = [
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

/** A change to an arrangement, for the markers in Insights. */

/** The import and export file: arrangements and blocks, so they can live in a test repo. */

/** A node after blocks are filled in, defaults applied and the tree flattened. */

const MAX_COUNT = 10_000;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;
/** Placeholders that number items; the scope placeholders ({run}, {pipeline}, {suite}, {test}) only make names unique. */
const PLACEHOLDERS = ["n", "nn", "nnn", "parent"];
const SCOPE_PLACEHOLDERS = ["run", "pipeline", "suite", "test"];

/** Tags that make names unique when arrange runs happen at the same time in one test environment. */

/** A short tag that is the same for the same request id: FNV-1a, base 36, six characters. */
export function runTag(requestId        )         {
  let h = 0x811c9dc5;
  for (let i = 0; i < requestId.length; i++) {
    h ^= requestId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(6, "0").slice(-6);
}

/** A tag safe in a name: lower case letters, digits and dashes, at most 24 characters. */
export function nameTag(value        )         {
  return (
  value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "x"
  );
}

/** Problems with a name pattern, or [] when it is fine. */
export function patternErrors(pattern        , count        )           {
  const errors           = [];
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
export function renderName(pattern        , index        , parentName = "", naming         )         {
  const n = index + 1;
  let name = pattern
    .replaceAll("{nnn}", String(n).padStart(3, "0"))
    .replaceAll("{nn}", String(n).padStart(2, "0"))
    .replaceAll("{n}", String(n))
    .replaceAll("{parent}", parentName);
  for (const p of SCOPE_PLACEHOLDERS) {
    const value = naming?.[p                ];
    name = value ? name.replaceAll(`{${p}}`, nameTag(value)) : name.replace(new RegExp(`[-_ .]?\\{${p}\\}`, "g"), "");
  }
  return name.trim();
}

/**
 * The final name of an item when names must be unique: a per-test item gets the run's tag, a shared item the
 * pipeline's, unless its pattern already has a scope placeholder or is made from its parent's (unique) name.
 */
export function uniqueName(pattern        , reuse       , index        , parentName        , naming        )         {
  const name = renderName(pattern, index, parentName, naming);
  if (/\{(run|pipeline|suite|test|parent)\}/.test(pattern)) return name;
  if (reuse === "test") return `${name}-${nameTag(naming.run)}`;
  return naming.pipeline ? `${name}-${nameTag(naming.pipeline)}` : name;
}

function own   (value               , fallback   )    {
  return value === undefined ? fallback : value;
}

/**
 * Fills in blocks, applies defaults, flattens the tree and checks it: unknown kinds and blocks, duplicate ids, missing
 * dependencies, cycles and bad name patterns all come back as sentences in `errors`.
 */
export function resolve(arrangement                            , blocks                  , kinds                     = CASE_KINDS)           {
  const errors           = [];
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  const kindNames = new Set(kinds.map((k) => k.kind));
  const nodes                 = [];
  const byId = new Map                      ();

  const visit = (raw               , depth        , parent                          , inBlock                    )       => {
    let node = raw;
    let fromBlock = inBlock;
    const children = raw.children ?? [];
    let blockChildren                  = [];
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
    if (!(REUSE_SCOPES                     ).includes(reuse)) errors.push(`"${name}": reuse must be one of ${REUSE_SCOPES.join(", ")}`);
    const ifExists = own(node.ifExists, reuse === "test" ? "new" : "reuse");
    if (!(IF_EXISTS                     ).includes(ifExists)) errors.push(`"${name}": if it exists must be one of ${IF_EXISTS.join(", ")}`);
    const cleanup = own(node.cleanup, reuse === "test" ? "delete" : "keep");
    if (!(CLEANUPS                     ).includes(cleanup)) errors.push(`"${name}": cleanup must be keep or delete`);
    const pattern = node.pattern?.trim() || (count > 1 ? (parentMakes && count === parentMakes.count ? `{parent} ${node.label}` : `${node.label} {nn}`) : node.label);
    if (node.kind) for (const e of patternErrors(pattern, count)) errors.push(`The name pattern "${pattern}" of "${name}": ${e}`);
    const batch = own(node.batch, 1);
    if (!Number.isInteger(batch) || batch < 1 || batch > 1000) errors.push(`"${name}": a batch must be from 1 to 1000`);
    const resolved               = {
      id: node.id,
      label: node.label || node.id,
      kind: node.kind,
      count: node.kind ? count : 0,
  pattern,
      needs: [...(parentMakes ? [parentMakes.id] : []), ...(node.dependsOn ?? []).filter((d) => d !== parentMakes?.id)],
      reuse: reuse         ,
      ifExists: ifExists            ,
      cleanup: cleanup           ,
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
  const state = new Map                   ();
  const stack           = [];
  let cycle                  = null;
  const wave = (id        )         => {
    const n = byId.get(id) ;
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
  if (cycle) errors.push(`A cycle: ${(cycle            ).map((id) => byId.get(id)?.label ?? id).join(" → ")}; something has to come first`);

  return { nodes, byId, errors, waves: Math.max(0, ...nodes.map((n) => n.wave)) };
}

/** One resource to arrange: item `index` of a node. */

/** Which item of a node with `count` items belongs to item `index` of a node with `mine` items. */
export function matchIndex(index        , mine        , count        )         {
  if (count <= 1) return 0;
  if (count === mine) return index;
  return index % count;
}

/** Every item to arrange, in an order where what an item needs comes before it. With `naming`, names are unique per run. */
export function expand(resolved          , naming         )                {
  if (resolved.errors.length) return [];
  const items                = [];
  const byKey = new Map                     ();
  const order = [...resolved.nodes].filter((n) => n.kind).sort((a, b) => a.wave - b.wave);
  for (const n of order) {
    for (let i = 0; i < n.count; i++) {
      const ownKeys = n.needs.map((d) => `${d}#${matchIndex(i, n.count, resolved.byId.get(d) .count)}`).filter((k) => byKey.has(k));
      const all = n.startEach ? ownKeys : n.needs.flatMap((d) => Array.from({ length: resolved.byId.get(d) .count }, (_, j) => `${d}#${j}`));
      const parentKey = n.parent ? ownKeys.find((k) => k.startsWith(`${n.parent}#`)) : ownKeys[0];
      const parentName = (parentKey ?? ownKeys[0]) ? (byKey.get((parentKey ?? ownKeys[0]) )?.name ?? "") : "";
      const item              = {
        key: `${n.id}#${i}`,
        node: n.id,
        index: i,
        kind: n.kind ,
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

/** What already exists, as far as this arrange run can know: per scope, the names made earlier (by kind). */

/**
 * Per test: always made. Per suite or per pipeline, when the scope already has it: reuse by name looks it up (one call),
 * skip does nothing, make new makes another one.
 */
export function decide(node              , item             , existing          )         {
  if (node.reuse === "test" || node.ifExists === "new") return "create";
  if (!existing.has(node.reuse, item.kind, item.name)) return "create";
  return node.ifExists === "skip" ? "skip" : "lookup";
}

/** What the tests get for one item. */

/**
 * The object handed to the tests: every node under its handle (`users.reporter` → env.users.reporter), one item as an
 * object, several as an array. A handle inside an array's handle becomes a property of that array.
 */
export function buildHandles(resolved          , entities                             )                          {
  const env                          = {};
  const sorted = [...resolved.nodes].filter((n) => n.kind).sort((a, b) => a.handle.split(".").length - b.handle.split(".").length);
  for (const n of sorted) {
    const list = Array.from({ length: n.count }, (_, i) => entities.get(`${n.id}#${i}`)).filter((e)              => !!e);
    const value          = n.count === 1 ? list[0] : list;
    if (value === undefined) continue;
    const path = n.handle.split(".");
    let target                          = env;
    for (const part of path.slice(0, -1)) {
      const next = target[part];
      if (next && typeof next === "object") target = next                           ;
      else {
        const made                          = {};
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
export function memberName(part        , pascal = false)         {
  const words = part.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join("");
  return pascal ? camel.charAt(0).toUpperCase() + camel.slice(1) : camel;
}

/** "In a test": how a test gets this node, in TypeScript and C#. */
export function codeSample(arrangement                         , node                                                  , lang             )         {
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
export function parseArrangeFile(input         )                                                                 {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, error: "The file must hold one JSON object." };
  const o = input                           ;
  if (o.format !== ARRANGE_FORMAT) return { ok: false, error: `This is not an arrangements file (format "${ARRANGE_FORMAT}").` };
  if (o.version !== ARRANGE_FORMAT_VERSION) return { ok: false, error: `Version ${String(o.version)} is not supported; this page reads version ${ARRANGE_FORMAT_VERSION}.` };
  const arrangements = Array.isArray(o.arrangements) ? o.arrangements : [];
  const blocks = Array.isArray(o.blocks) ? o.blocks : [];
  const now = new Date().toISOString();
  const text = (v         , max = 200) => (typeof v === "string" ? v.slice(0, max) : "");
  const node = (v         , depth        )                       => {
    if (!v || typeof v !== "object" || depth > 12) return null;
    const n = v                           ;
    if (typeof n.id !== "string" || typeof n.label !== "string") return null;
    const out                = { id: n.id.slice(0, 60), label: n.label.slice(0, 120) };
    if (typeof n.kind === "string") out.kind = n.kind.slice(0, 60);
    if (typeof n.count === "number") out.count = n.count;
    if (typeof n.pattern === "string") out.pattern = n.pattern.slice(0, 120);
    if (Array.isArray(n.dependsOn)) out.dependsOn = n.dependsOn.filter((d)              => typeof d === "string").slice(0, 50);
    for (const key of ["reuse", "ifExists", "cleanup", "handle", "block", "note"]         ) if (typeof n[key] === "string") (out                                      )[key] = (n[key]          ).slice(0, 120);
    if (typeof n.batch === "number") out.batch = n.batch;
    if (n.startEach === true) out.startEach = true;
    if (n.attrs && typeof n.attrs === "object" && !Array.isArray(n.attrs))
      out.attrs = Object.fromEntries(Object.entries(n.attrs                           ).filter(([, x]) => typeof x === "string").slice(0, 20))                          ;
    if (Array.isArray(n.children)) out.children = n.children.map((c) => node(c, depth + 1)).filter((c)                     => !!c);
    return out;
  };
  const file              = {
    format: ARRANGE_FORMAT,
    version: ARRANGE_FORMAT_VERSION,
    arrangements: arrangements
      .filter((a)                               => !!a && typeof a === "object" && typeof (a                           ).id === "string")
      .map((a) => ({
        id: text(a.id, 60),
        name: text(a.name, 120) || text(a.id, 60),
        suite: text(a.suite, 60) || "Unsorted",
        tests: typeof a.tests === "number" && a.tests >= 0 ? Math.floor(a.tests) : 0,
        description: text(a.description, 300) || undefined,
        concurrency: typeof a.concurrency === "number" && a.concurrency >= 1 ? Math.floor(a.concurrency) : undefined,
        revision: typeof a.revision === "number" ? Math.floor(a.revision) : 1,
        changes: Array.isArray(a.changes)
          ? (a.changes                             ).filter((c) => c && typeof c.revision === "number").map((c) => ({ revision: c.revision          , at: text(c.at, 40), note: text(c.note, 120) }))
          : undefined,
        nodes: (Array.isArray(a.nodes) ? a.nodes : []).map((n) => node(n, 0)).filter((n)                     => !!n),
        updatedAt: text(a.updatedAt, 40) || now,
      })),
    blocks: blocks
      .filter((b)                               => !!b && typeof b === "object" && typeof (b                           ).id === "string")
      .map((b) => ({ id: text(b.id, 60), name: text(b.name, 120) || text(b.id, 60), description: text(b.description, 300), node: node(b.node, 0) , updatedAt: text(b.updatedAt, 40) || now }))
      .filter((b) => !!b.node),
  };
  if (!file.arrangements.length && !file.blocks.length) return { ok: false, error: "The file has no arrangements or blocks." };
  return { ok: true, file };
}

export function toArrangeFile(arrangements                        , blocks                  )              {
  return { format: ARRANGE_FORMAT, version: ARRANGE_FORMAT_VERSION, arrangements: [...arrangements], blocks: [...blocks] };
}
