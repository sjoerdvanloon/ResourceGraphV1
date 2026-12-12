// The Arrange run screen's model, from a run's events: waves of steps, each with a state (Reused, Created, Retried,
// Failed), a timeline of waiting and creating per step, the plain sentence (and its simple form), the tests and what
// was handed to them (final names and external ids, from `arrange.item`).
import type { GraphEvent, ItemAction, TestResult } from "../events.ts";
import { CASE_KINDS, expand, resolve, type Arrangement, type Block, type Resolved } from "./blueprint.ts";
import { seconds } from "./insights.ts";
import { recorded, recordedActions, simulateArrangement } from "./simulate.ts";

export type StepState = "reused" | "created" | "retried" | "failed";
export const STEP_STATE_LABELS: Record<StepState, string> = { reused: "Reused", created: "Created", retried: "Retried", failed: "Failed" };
export const STEP_STATE_TONES: Record<StepState, string> = { reused: "info", created: "good", retried: "warning", failed: "bad" };

export interface RunStep {
  node: string;
  label: string;
  kind: string;
  wave: number;
  items: number;
  created: number;
  reused: number;
  failed: number;
  calls: number;
  retries: number;
  state: StepState;
  /** From the run's start to its first call (waiting for what it needs, then for a slot). */
  waitMs: number;
  /** From its first call's start to its last call's end. */
  busyMs: number;
  endMs: number;
  /** Ends last in its wave: the wave waits for it. */
  critical: boolean;
  /** The handle the tests find it under. */
  handle: string;
}

export interface HandedItem {
  key: string;
  node: string;
  handle: string;
  name: string;
  externalId?: string;
  action: ItemAction;
  via?: "lookup" | "skip";
}

export interface RunView {
  arrangement?: string;
  name: string;
  suite?: string;
  revision?: number;
  makespanMs: number;
  ready: boolean;
  waves: { wave: number; steps: RunStep[] }[];
  sentence: string;
  simpleSentence: string;
  tests: { test: string; got?: string; result: TestResult }[];
  handed: HandedItem[];
}

function lower(label: string): string {
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/** The run screen's model. With the arrangement (and blocks) it knows labels, waves and handles of skipped steps too. */
export function runView(events: readonly GraphEvent[], arrangement?: Arrangement, blocks: readonly Block[] = []): RunView {
  const resolved: Resolved | undefined = arrangement ? resolve(arrangement, blocks) : undefined;
  const ok = resolved && !resolved.errors.length ? resolved : undefined;
  let name = arrangement?.name ?? "Arrange run";
  let suite = arrangement?.suite;
  let revision = arrangement?.revision;
  let id = arrangement?.id;
  const labels = new Map<string, string>();
  const steps = new Map<string, RunStep>();
  const callNode = new Map<string, string>();
  const callStart = new Map<string, number>();
  const firstStart = new Map<string, number>();
  let start = Infinity;
  let end = 0;
  const step = (node: string, kind = "", wave = 1): RunStep => {
    let s = steps.get(node);
    if (!s) {
      const r = ok?.byId.get(node);
      s = {
        node,
        label: r?.label ?? labels.get(node) ?? node,
        kind: r?.kind ?? kind,
        wave: r?.wave ?? wave,
        items: 0,
        created: 0,
        reused: 0,
        failed: 0,
        calls: 0,
        retries: 0,
        state: "created",
        waitMs: 0,
        busyMs: 0,
        endMs: 0,
        critical: false,
        handle: r?.handle ?? node,
      };
      steps.set(node, s);
    }
    return s;
  };
  const handed: HandedItem[] = [];
  const tests: RunView["tests"] = [];
  const hasItems = events.some((e) => e.event === "arrange.item");
  const callSize = new Map<string, number>();
  for (const e of events) {
    start = Math.min(start, e.ts);
    if (e.event !== "test.ended") end = Math.max(end, e.ts);
    if (e.event === "run.info") {
      name = arrangement?.name ?? e.name ?? name;
      suite = suite ?? e.suite;
      revision = revision ?? e.revision;
      id = id ?? e.arrangement;
    } else if (e.event === "step.started" && e.label && e.operation) labels.set(e.operation, e.label);
    else if (e.event === "call.started") {
      const node = e.attrs?.node ?? e.operation ?? e.resource ?? "?";
      const s = step(node, e.attrs?.kind, Number(e.attrs?.wave) || 1);
      s.calls++;
      callNode.set(e.call, node);
      callStart.set(e.call, e.ts);
      callSize.set(e.call, e.resources?.length ?? 1);
      if (!firstStart.has(node)) firstStart.set(node, e.ts);
    } else if (e.event === "call.retried") {
      const node = callNode.get(e.call);
      if (node) step(node).retries++;
    } else if (e.event === "call.succeeded" || e.event === "call.failed") {
      const node = callNode.get(e.call);
      if (node) {
        const s = step(node);
        s.endMs = Math.max(s.endMs, e.ts);
        // A run from before item reports: count what its calls made.
        if (!hasItems) {
          const n = Math.max(1, callSize.get(e.call) ?? 1);
          if (e.event === "call.succeeded") s.created += n;
          else s.failed += n;
        }
      }
    } else if (e.event === "arrange.item") {
      const s = step(e.node, e.kind);
      s.items++;
      if (e.action === "created") s.created++;
      else if (e.action === "reused") s.reused++;
      else if (e.action === "failed") s.failed++;
      handed.push({ key: e.key, node: e.node, handle: s.handle, name: e.name, externalId: e.externalId, action: e.action, via: e.via });
    } else if (e.event === "test.ended") tests.push({ test: e.test, got: e.got, result: e.result });
  }
  if (!Number.isFinite(start)) start = 0;
  // Steps the arrangement has that made no call and reported nothing (nothing to do) still show, as reused.
  if (ok) for (const n of ok.nodes) if (n.kind && !steps.has(n.id) && n.count > 0) step(n.id).reused = n.count;
  for (const s of steps.values()) {
    if (!s.items) s.items = s.created + s.reused + s.failed || s.calls;
    const first = firstStart.get(s.node);
    s.waitMs = first === undefined ? 0 : first - start;
    s.busyMs = first === undefined ? 0 : s.endMs - first;
    s.endMs = first === undefined ? 0 : s.endMs - start;
    s.state = s.failed ? "failed" : s.retries ? "retried" : s.created ? "created" : "reused";
  }
  const byWave = new Map<number, RunStep[]>();
  for (const s of steps.values()) byWave.set(s.wave, [...(byWave.get(s.wave) ?? []), s]);
  const waves = [...byWave.keys()].sort((a, b) => a - b).map((wave) => {
    const list = byWave.get(wave)!.sort((a, b) => a.endMs - b.endMs || a.label.localeCompare(b.label));
    const last = list.reduce((m, s) => (s.endMs > m.endMs ? s : m), list[0]);
    if (last.endMs > 0) last.critical = true;
    return { wave, steps: list };
  });
  const makespanMs = end - start;
  const failedSteps = [...steps.values()].filter((s) => s.state === "failed");
  const ready = failedSteps.length === 0;
  const slowest = [...steps.values()].reduce<RunStep | undefined>((m, s) => (!m || s.busyMs > m.busyMs ? s : m), undefined);
  const reusedWaves = waves.filter((w) => w.steps.every((s) => s.state === "reused"));
  const parts: string[] = [];
  let simple: string;
  if (!ready) {
    const items = failedSteps.reduce((n, s) => n + s.failed, 0);
    const names = failedSteps.slice(0, 3).map((s) => lower(s.label));
    if (failedSteps.length > 3) names.push(`${failedSteps.length - 3} more`);
    // In a typed graph every resource is a step of its own, so counting its items says nothing.
    const single = failedSteps.every((s) => s.items === 1);
    parts.push(`Not ready: ${single ? "" : `${items} item${items === 1 ? "" : "s"} of `}${names.join(" and ")} could not be made, so the tests that need them cannot run.`);
    simple = `Something went wrong: ${names.join(" and ")} could not be made.`;
  } else {
    parts.push(`Ready in ${seconds(makespanMs)}.`);
    if (reusedWaves.length) {
      const reusedMs = Math.max(...reusedWaves.flatMap((w) => w.steps.map((s) => s.endMs)));
      parts.push(`Wave ${reusedWaves.map((w) => w.wave).join(" and ")} ${reusedWaves.length === 1 ? "was" : "were"} reused${reusedMs > 0 ? ` (${seconds(reusedMs)})` : ""}.`);
    }
    if (slowest && slowest.busyMs > 0) parts.push(`The slowest step is ${lower(slowest.label)}${slowest.items > 1 ? ` (${slowest.items})` : ""}: ${seconds(slowest.busyMs)}.`);
    const hint = ok && slowest && arrangement ? batchHint(events, arrangement, blocks, ok, slowest) : "";
    if (hint) parts.push(hint);
    const reused = [...steps.values()].filter((s) => s.state === "reused").map((s) => lower(s.label));
    const secs = Math.max(1, Math.round(makespanMs / 1000));
    const simpleParts = [`Everything was ready in ${secs} second${secs === 1 ? "" : "s"}.`];
    if (reused.length) simpleParts.push(`${reused.slice(0, 3).join(", ").replace(/^./, (c) => c.toUpperCase())}${reused.length > 3 ? " and more" : ""} ${reused.length === 1 ? "was" : "were"} already there.`);
    if (slowest && slowest.busyMs > 0) simpleParts.push(`Making the ${lower(slowest.label)} took the longest.`);
    simple = simpleParts.join(" ");
  }
  return { arrangement: id, name, suite, revision, makespanMs, ready, waves, sentence: parts.join(" "), simpleSentence: simple, tests, handed };
}

/** "Making them in N batches would cut about X s", worked out by replaying this run with the slowest step batched. */
function batchHint(events: readonly GraphEvent[], arrangement: Arrangement, blocks: readonly Block[], resolved: Resolved, slowest: RunStep): string {
  const node = resolved.byId.get(slowest.node);
  const batchable = CASE_KINDS.find((k) => k.kind === node?.kind)?.batchable;
  if (!node || !batchable || node.batch > 1 || slowest.created < 6) return "";
  const rec = recorded(events);
  const actions = recordedActions(expand(resolved), rec, resolved);
  const base = simulateArrangement(arrangement, blocks, { replay: rec, actions, concurrency: rec.concurrency }).makespanMs;
  const after = simulateArrangement(arrangement, blocks, { replay: rec, actions, concurrency: rec.concurrency, tweak: (n) => n.id === node.id && (n.batch = 6) }).makespanMs;
  const saving = base - after;
  if (saving < 300) return "";
  return `Making them in ${Math.ceil(node.count / 6)} batches would cut about ${seconds(saving)}.`;
}
