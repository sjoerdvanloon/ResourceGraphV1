// The page: wires the sources (simulator, replay, live stream, console API) to the store, the graph and the panels.
import "@sjoerdvanloon/ui";
import { themeStyles } from "@sjoerdvanloon/ui/themes";
import type { SjRange, SjStat, SjSwitch, SjTabs, SjToggleGroup } from "@sjoerdvanloon/ui";
import "./style.css";
import { createApi, HELP } from "./core/api.ts";
import { RESOURCE_STATES, type GraphEvent, type ResourceState, type RunSource } from "./core/events.ts";
import { parseNdjson, sortByTime, toNdjson, type LineError } from "./core/ndjson.ts";
import { Replay, SPEEDS, type Step } from "./core/replay.ts";
import { DEFAULT_SETTINGS, Simulation, type Scenario, type ScenarioParam, type SimSettings } from "./core/sim/engine.ts";
import { SCENARIOS } from "./core/sim/scenarios.ts";
import { GraphStore, type ResourceRecord } from "./core/store.ts";
import { renderDetails } from "./ui/details.ts";
import { byId, duration, el, number, STATE_LABELS } from "./ui/dom.ts";
import { GraphView, type Palette } from "./ui/graph-view.ts";
import { HierarchyView } from "./ui/hierarchy-view.ts";
import { renderTiming } from "./ui/timing-panel.ts";
import { IndexedDbRunStore } from "./ui/run-store-idb.ts";
import { RunsPanel } from "./ui/runs-panel.ts";
import { makeRun, MemoryRunStore, parseRunFile, type RunMeta, type RunStore, type StoredRun } from "./core/runs.ts";
import { buildStepModel, stepImpacts, stepName, stepTotals, worthiest, type GroupBy, type StepImpact, type StepModel, type StepTotals } from "./core/steps.ts";
import { renderBoard, renderDetails as renderStepDetails, renderInstances, resolveSelected, signed, type HistoryRow, type Metric } from "./ui/steps-view.ts";
import { Waterfall } from "./ui/waterfall.ts";
import { EventsView } from "./ui/events-view.ts";
import { buildTimeline, criticalPath, impact, kindStats, type PathStep, type Timeline } from "./core/timing.ts";
import { LiveConnection } from "./ui/live.ts";
import { Session as Account, showAccount } from "./ui/session.ts";
import { savedRunId } from "./core/arrange/worker.ts";
import { ArrangeApp, type NowRunning } from "./ui/arrange/app.ts";

const style = document.createElement("style");
style.textContent = themeStyles;
document.head.append(style);

const prefersLight = window.matchMedia?.("(prefers-color-scheme: light)").matches;
document.body.dataset.sjMode = prefersLight ? "light" : "dark";

// ---------------------------------------------------------------- store and view

const store = new GraphStore();
const graphBox = byId("graph");

function readPalette(): Palette {
  const css = getComputedStyle(document.body);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return {
    states: {
      pending: v("--rg-pending", "#c8962c"),
      in_progress: v("--rg-in_progress", "#5b8fd6"),
      done: v("--rg-done", "#4e9a6a"),
      failed: v("--rg-failed", "#d0614b"),
      deleting: v("--rg-deleting", "#b07ad0"),
      deleted: v("--rg-deleted", "#6b6b6b"),
    },
    // See-through edges, so thousands of them read as a texture instead of a solid block.
    edge: withAlpha(v("--rg-edge", "#888888"), 0.45),
    depends: withAlpha(v("--rg-depends", "#a8c9b8"), 0.35),
    faded: withAlpha(v("--rg-edge", "#555555"), 0.18),
    label: v("--sj-ink", "#eeeeee"),
    selected: v("--rg-selected", "#ffffff"),
  };
}

function withAlpha(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
  if (!hex) return color;
  return `rgba(${parseInt(hex[1], 16)}, ${parseInt(hex[2], 16)}, ${parseInt(hex[3], 16)}, ${alpha})`;
}

let selected: string | null = null;
const view = new GraphView(graphBox, store, readPalette(), { onSelect: select });
const hierarchyBox = byId("hierarchy");
const hierarchy = new HierarchyView(hierarchyBox, store, readPalette(), { onSelect: select });

// ---------------------------------------------------------------- views

type ViewName = "steps" | "instances" | "hierarchy" | "large" | "waterfall" | "events" | "timing" | "runs" | "handed" | "trend";
let activeView: ViewName = "large";
const viewTabs = byId<SjTabs>("view-tabs");
viewTabs.label = "View";
viewTabs.idPrefix = "view";
// The live graph first: it is what a run looks like while it happens.
const VIEW_ITEMS: { value: ViewName; label: string; dev?: boolean }[] = [
  { value: "large", label: "Graph" },
  { value: "hierarchy", label: "Hierarchy" },
  { value: "steps", label: "Steps" },
  { value: "waterfall", label: "Waterfall" },
  { value: "events", label: "Events" },
  { value: "timing", label: "Timing", dev: true },
  { value: "handed", label: "Handed over" },
  { value: "trend", label: "Trend" },
  { value: "instances", label: "Instances", dev: true },
  { value: "runs", label: "Saved runs", dev: true },
];
viewTabs.items = VIEW_ITEMS.map(({ value, label }) => ({ value, label }));
viewTabs.value = activeView;
viewTabs.addEventListener("tab-change", (event) => showView(event.detail.value as ViewName));

/** Views that are a page of their own: the step details (or the runs) take the place of the node details. */
const WIDE_VIEWS: readonly ViewName[] = ["steps", "runs", "handed", "trend"];
/** Views that are not a picture of the graph: no "No resources yet". */
const PAGE_VIEWS: readonly ViewName[] = ["steps", "instances", "events", "runs", "handed", "trend"];

function showView(name: ViewName): void {
  activeView = name;
  viewTabs.value = name;
  const graphs = name === "large" || name === "hierarchy";
  document.body.classList.toggle("wide-view", WIDE_VIEWS.includes(name));
  graphBox.hidden = name !== "large";
  hierarchyBox.hidden = name !== "hierarchy";
  waterfallBox.hidden = name !== "waterfall";
  eventsBox.hidden = name !== "events";
  byId("events-tools").hidden = name !== "events";
  byId("steps").hidden = name !== "steps";
  byId("instances").hidden = name !== "instances";
  byId("timing").hidden = name !== "timing";
  byId("runs").hidden = name !== "runs";
  byId("handed-view").hidden = name !== "handed";
  // The run bar (pick a run, compare, the headline) belongs to the step views; the graph gets the room otherwise.
  byId("run-bar").hidden = !(name === "steps" || name === "instances" || name === "timing");
  byId("trend-view").hidden = name !== "trend";
  if (name === "handed") arrange.renderHanded();
  if (name === "trend") arrange.renderTrend(byId("trend-view"));
  byId("graph-empty").hidden = PAGE_VIEWS.includes(name) || store.stats.resources > 0;
  byId("steps-tools").hidden = name !== "steps";
  byId("instances-tools").hidden = name !== "instances";
  byId("hierarchy-tools").hidden = name !== "hierarchy";
  byId("waterfall-tools").hidden = name !== "waterfall";
  for (const node of document.querySelectorAll<HTMLElement>(".graph-only")) node.hidden = !graphs;
  for (const node of document.querySelectorAll<HTMLElement>(".large-only")) node.hidden = name !== "large";
  for (const node of document.querySelectorAll<HTMLElement>(".hierarchy-only")) node.hidden = name !== "hierarchy";
  if (name === "hierarchy") {
    hierarchy.resize();
    hierarchy.update(true);
    lastCollapseOptions = "";
    updateCollapse();
  } else if (name === "large") view.refresh();
  else if (name === "runs") void runsPanel.refresh();
  else if (name === "events") eventsView.update(true);
  else if (name !== "handed" && name !== "trend") updateTiming(true);
  if (name === "steps" || name === "instances") {
    stepsRenderKey = "";
    updateSteps(true);
  }
}

// Every event of the run in order: fills in live and stops at Playback's position (store.log is both).
const eventsBox = byId("events");
const eventsView = new EventsView(eventsBox, { filter: byId<SjToggleGroup>("events-filter"), count: byId("events-count") }, store, { onSelect: (id) => select(id) });

// ---------------------------------------------------------------- timing

const waterfallBox = byId("waterfall");
const waterfall = new Waterfall(waterfallBox, store, readPalette(), { onSelect: (id) => select(id) });
const fasterRange = byId<SjRange>("faster");
let timing: { version: number; timeline: Timeline; path: PathStep[]; pathResources: string[] } | null = null;
let impactKey = "";
let lastTimingAt = 0;

fasterRange.label = "Make calls faster by";
fasterRange.min = 10;
fasterRange.max = 90;
fasterRange.step = 10;
fasterRange.value = 50;
function showFaster(value: number): void {
  fasterRange.value = value;
  byId("faster-output").textContent = `${fasterRange.value}%`;
  fasterRange.valueText = `${fasterRange.value}%`;
}
showFaster(50);
fasterRange.addEventListener("value-input", (event) => showFaster((event as CustomEvent<{ value: number }>).detail.value));
fasterRange.addEventListener("value-change", (event) => {
  showFaster(event.detail.value);
  updateTiming(true);
});
byId<SjSwitch>("critical-only").addEventListener("switch-change", (event) => waterfall.setCriticalOnly(event.detail.checked));

/** Recomputes the timeline (at most once a second while a run goes on) and redraws the timing views that are open. */
function updateTiming(force = false): void {
  const version = store.stats.events;
  const now = performance.now();
  let changed = false;
  if (!timing || timing.version !== version) {
    if (!force && now - lastTimingAt < 1000) return;
    lastTimingAt = now;
    const timeline = buildTimeline(store);
    const path = criticalPath(timeline);
    const pathResources = path.flatMap((s) => timeline.byId.get(s.task)?.resources ?? []);
    timing = { version, timeline, path, pathResources };
    changed = true;
    const statChain = byId<SjStat>("stat-chain");
    if (path.length) {
      statChain.setAttribute("value", duration(timeline.makespan));
      statChain.setAttribute("note", `${path.length} calls · show it`);
    } else {
      statChain.setAttribute("value", "–");
      statChain.setAttribute("note", "nothing finished yet");
    }
  }
  if (activeView === "waterfall" && (changed || force))
    waterfall.setData(timing.timeline, timing.path.map((s) => s.task));
  if (activeView === "waterfall" && force) waterfall.resize();
  if (activeView === "timing") {
    const key = `${version}:${fasterRange.value}`;
    if (key !== impactKey) {
      impactKey = key;
      const tl = timing.timeline;
      renderTiming(
        tl.tasks.length
          ? { timeline: tl, path: timing.path, kinds: kindStats(tl, timing.path), impact: impact(tl, { faster: fasterRange.value / 100 }) }
          : null,
        {
          highlight: (ids) => {
            highlight(ids);
            showView("hierarchy");
          },
          select: (id) => select(id),
        },
      );
    }
  }
}

function showCriticalPath(): void {
  updateTiming(true);
  if (!timing?.pathResources.length) return;
  highlight(timing.pathResources);
  select(timing.pathResources[timing.pathResources.length - 1]);
  if (activeView !== "large" && activeView !== "hierarchy") showView("hierarchy");
}
byId("show-path").addEventListener("click", showCriticalPath);

const collapseToggle = byId<SjToggleGroup>("collapse-kinds");
collapseToggle.label = "Collapse a kind into a count";
collapseToggle.multiple = true;
collapseToggle.allowEmpty = true;
let lastCollapseOptions = "";
collapseToggle.addEventListener("selection-change", (event) => {
  const byKey = new Map([...typeKeys].map(([type, key]) => [key, type]));
  hierarchy.setCollapsed(event.detail.value.map((key) => byKey.get(key)).filter((t): t is string => t !== undefined));
});

function updateCollapse(): void {
  const layout = hierarchy.layout;
  const kinds = layout ? layout.kinds.filter((k) => !layout.linkKinds.includes(k)).slice(0, 50) : [];
  const options = kinds.map((kind) => ({ value: typeKey(kind), label: kind, count: store.stats.byType.get(kind) ?? 0 }));
  const json = JSON.stringify(options);
  if (json === lastCollapseOptions) return;
  lastCollapseOptions = json;
  collapseToggle.options = options;
  collapseToggle.value = kinds.filter((k) => hierarchy.collapsed.has(k)).map((k) => typeKey(k));
  collapseToggle.hidden = options.length === 0;
}

// ---------------------------------------------------------------- steps, run bar and simple mode

const SIMPLE_KEY = "resourcegraph.simple";
let simple = readSimple();
let groupBy: GroupBy = "collection";
let metric: Metric = "total";
let selectedStep: string | null = null;
let instancesStep: string | "all" = "selected";
let instancesGroup = "status";
let steps: { version: number; groupBy: GroupBy; model: StepModel; impacts: StepImpact | null; impactsFor: number } | null = null;
let lastImpactAt = 0;
let stepsRenderKey = "";
let savedRuns: RunMeta[] = [];
/** "auto": the newest saved run other than this one. */
let compareChoice = "auto";
const totalsCache = new Map<string, StepTotals>();
const totalsLoading = new Set<string>();
let totalsVersion = 0;

function readSimple(): boolean {
  try {
    return localStorage.getItem(SIMPLE_KEY) === "1";
  } catch {
    return false;
  }
}

const effectiveGroup = (): GroupBy => (simple ? "collection" : groupBy);

/** A saved run's step totals; loads it in the background the first time (and redraws when it is there). */
function totalsFor(id: string, g: GroupBy): StepTotals | undefined {
  const key = `${id}|${g}`;
  const hit = totalsCache.get(key);
  if (hit || totalsLoading.has(key)) return hit;
  totalsLoading.add(key);
  runStore
    .get(id)
    .then((run) => {
      if (run) totalsCache.set(key, stepTotals(run.events, g));
    })
    .catch(() => undefined)
    .finally(() => {
      totalsLoading.delete(key);
      totalsVersion++;
    });
  return undefined;
}

function compareId(): string | null {
  if (compareChoice === "none") return null;
  const current = session?.id;
  if (compareChoice !== "auto") return compareChoice !== current && savedRuns.some((r) => r.id === compareChoice) ? compareChoice : null;
  // Automatically: the newest other run of the same scenario (or with the same name), so the deltas mean something.
  const meta = savedRuns.find((r) => r.id === current);
  const scenario = session?.scenario ?? meta?.scenario;
  const name = (meta?.name ?? session?.name ?? "").replace(/ \(stopped\)$/, "");
  const others = savedRuns.filter((r) => r.id !== current);
  const match = scenario ? others.find((r) => r.scenario === scenario) : others.find((r) => r.name.replace(/ \(stopped\)$/, "") === name);
  return match?.id ?? null;
}

async function refreshSavedRuns(): Promise<void> {
  try {
    savedRuns = await runStore.list();
  } catch {
    savedRuns = [];
  }
  stepsRenderKey = "";
  renderSteps();
}

function shortDate(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

const SOURCE_WORDS: Record<string, string> = { simulated: "simulated", replayed: "replayed log", live: "live stream", recorded: "recorded script" };

/** Builds the step model from the timeline (when it changed) and works out the impacts at most every 2.5 s. */
function updateSteps(force = false): void {
  if (!timing) return;
  const g = effectiveGroup();
  if (!steps || steps.version !== timing.version || steps.groupBy !== g) {
    const keep = steps && steps.groupBy === g ? steps.impacts : null;
    steps = { version: timing.version, groupBy: g, model: buildStepModel(store, timing.timeline, g, timing.path), impacts: keep, impactsFor: -1 };
  }
  const now = performance.now();
  if (steps.impactsFor !== steps.version && steps.model.nodes.length && (force || now - lastImpactAt > 2500)) {
    lastImpactAt = now;
    steps.impacts = stepImpacts(timing.timeline, steps.model);
    steps.impactsFor = steps.version;
  }
  renderSteps();
}

function renderSteps(): void {
  if (!steps || !timing) return;
  const cmpId = compareId();
  const cmpTotals = cmpId ? totalsFor(cmpId, steps.groupBy) : undefined;
  const key = [steps.version, steps.groupBy, steps.impactsFor, metric, simple, selectedStep, cmpId, totalsVersion, activeView, instancesStep, instancesGroup, savedRuns.length, session?.id].join("|");
  if (key === stepsRenderKey) return;
  stepsRenderKey = key;
  const { model, impacts } = steps;
  const best = impacts ? worthiest(model, impacts) : undefined;
  if (!selectedStep && best) selectedStep = best.node.key;
  const cmpMeta = cmpId ? savedRuns.find((r) => r.id === cmpId) : undefined;
  renderRunBar(model, impacts, best, cmpMeta, cmpTotals);
  updateStepControls(model);
  const data = {
    model,
    impacts,
    compare: cmpMeta && cmpTotals ? { id: cmpMeta.id, name: cmpMeta.name, totals: cmpTotals } : null,
    metric: simple ? ("total" as Metric) : metric,
    simple,
    selected: selectedStep,
  };
  const handlers = {
    select: (k: string) => {
      selectedStep = k;
      renderSteps();
    },
    openInstances: () => {
      instancesStep = "selected";
      showView("instances");
      byId("view-tabs").scrollIntoView({ block: "nearest" });
    },
  };
  if (activeView === "steps") {
    renderBoard(byId("steps-board"), data, handlers);
    renderStepDetails(byId("step-details"), { ...data, history: historyRows(model, cmpId), store, timeline: timing.timeline }, handlers);
  }
  if (activeView === "instances") {
    const node = instancesStep === "all" ? undefined : resolveSelected(model, selectedStep) ?? model.nodes[0];
    renderInstances(byId("instances-list"), { model, node, store, timeline: timing.timeline, group: instancesGroup, simple }, (id) => select(id));
  }
}

/** "This step in every run": the last ten saved runs that have this step (oldest first), and this run if it is not saved yet. */
function historyRows(model: StepModel, cmpId: string | null): HistoryRow[] {
  const node = resolveSelected(model, selectedStep);
  if (!node) return [];
  const current = session?.id;
  const rows: HistoryRow[] = [];
  // Looks through the newest 30 saved runs; a run without this step (another scenario) is left out once its totals are in.
  for (const r of savedRuns.slice(0, 30)) {
    if (rows.length >= 10) break;
    const isCurrent = r.id === current;
    const totals = isCurrent ? undefined : totalsFor(r.id, model.groupBy);
    const t = isCurrent ? node : totals?.steps.get(node.key);
    if (!t && totals) continue;
    rows.push({ id: r.id, name: r.name, date: shortDate(r.createdAt), current: isCurrent, compare: r.id === cmpId, calls: t?.calls, p95Ms: t?.p95Ms, totalMs: t?.totalMs });
  }
  rows.reverse();
  if (!savedRuns.some((r) => r.id === current))
    rows.push({ id: "current", name: session?.name ?? "This run", date: "not saved yet", current: true, compare: false, calls: node.calls, p95Ms: node.p95Ms, totalMs: node.totalMs });
  return rows;
}

function modelLine(model: StepModel): string {
  const order = new Map<string, { wave: number; start: number; kinds: Set<string> }>();
  for (const n of model.nodes) {
    const c = order.get(n.collection) ?? { wave: n.wave, start: n.firstStart, kinds: new Set<string>() };
    c.wave = Math.min(c.wave, n.wave);
    c.start = Math.min(c.start, n.firstStart);
    for (const k of n.kinds) c.kinds.add(k);
    order.set(n.collection, c);
  }
  const parts = [...order.entries()]
    .sort((a, b) => a[1].wave - b[1].wave || a[1].start - b[1].start)
    .map(([name, c]) => {
      const kinds = [...c.kinds].filter((k) => k !== name);
      return kinds.length ? `${name} (${kinds.join(", ")})` : name;
    });
  return parts.length ? `Model: ${parts.join(" → ")}` : "";
}

let lastRunOptions = "";
let lastCompareOptions = "";

function renderRunBar(
  model: StepModel,
  impacts: StepImpact | null,
  best: ReturnType<typeof worthiest>,
  cmpMeta: RunMeta | undefined,
  cmpTotals: StepTotals | undefined,
): void {
  const current = session?.id;
  const inList = savedRuns.some((r) => r.id === current);
  // The run picker: this run if it is not saved yet, then every saved run.
  const runOptions: [string, string][] = [];
  if (store.stats.events && !inList) runOptions.push(["__current", `${session?.name ?? store.info.name ?? "This run"} (not saved yet)`]);
  for (const r of savedRuns) runOptions.push([r.id, `${r.name} · ${shortDate(r.createdAt)}`]);
  if (!store.stats.events) runOptions.unshift(["__none", savedRuns.length ? "Choose a run" : "No runs yet"]);
  const runPick = byId<HTMLSelectElement>("run-pick");
  const runJson = JSON.stringify(runOptions);
  if (runJson !== lastRunOptions) {
    lastRunOptions = runJson;
    runPick.replaceChildren(...runOptions.map(([value, label]) => el("option", { text: label, attrs: { value } })));
  }
  runPick.value = inList && current ? current : runOptions[0][0];
  const comparePick = byId<HTMLSelectElement>("compare-pick");
  const cmpOptions: [string, string][] = [["none", "None"], ...savedRuns.filter((r) => r.id !== current).map((r): [string, string] => [r.id, `${r.name} · ${shortDate(r.createdAt)}`])];
  const cmpJson = JSON.stringify(cmpOptions);
  if (cmpJson !== lastCompareOptions) {
    lastCompareOptions = cmpJson;
    comparePick.replaceChildren(...cmpOptions.map(([value, label]) => el("option", { text: label, attrs: { value } })));
  }
  comparePick.value = cmpMeta?.id ?? "none";

  const meta = savedRuns.find((r) => r.id === current);
  const source = session?.source ?? store.info.source;
  const bits = [meta ? shortDate(meta.createdAt) : store.stats.events ? "now" : "", source ? SOURCE_WORDS[source] : "", store.info.concurrency && !simple ? `${store.info.concurrency} at once` : ""];
  byId("run-line").textContent = bits.filter(Boolean).join(" · ");
  const makespan = timing?.timeline.makespan ?? 0;
  byId("run-makespan").textContent = store.stats.events ? duration(makespan) : "–";
  const delta = byId("run-delta");
  if (cmpTotals && cmpMeta && store.stats.events) {
    const d = makespan - cmpTotals.makespan;
    delta.textContent = `${signed(d, true)} vs ${cmpMeta.name}`;
    delta.className = `delta dev-only ${Math.abs(d) < 50 ? "same" : d < 0 ? "better" : "worse"}`;
  } else delta.textContent = "";
  byId("run-model").textContent = modelLine(model);

  const headline = byId("headline");
  if (!model.nodes.length) {
    headline.replaceChildren();
    return;
  }
  if (!impacts || !best) {
    headline.textContent = "Working out which step is worth speeding up…";
    return;
  }
  const busiest = [...model.nodes].sort((a, b) => b.busyMs - a.busyMs)[0];
  const n = best.savedMs >= 1 ? best.node : busiest;
  const share = impacts.baselineMs > 0 ? Math.round((best.savedMs / impacts.baselineMs) * 100) : 0;
  let text: string;
  if (best.savedMs < 1)
    text = simple
      ? `${n.name} takes the most time: busy ${duration(n.busyMs)} of the ${duration(makespan)} run. Speeding up one step alone would not finish the run sooner.`
      : `No single step stands out: making any one step twice as fast would not shorten the run. ${n.name} is the busiest (${duration(n.busyMs)}).`;
  else
    text = simple
      ? `Worth improving first: ${n.name}. It was busy ${duration(n.busyMs)} of the ${duration(makespan)} run; twice as fast would finish the run ${duration(best.savedMs)} sooner.`
      : `${n.name} is the step most worth speeding up: twice as fast would make the whole run ${duration(best.savedMs)} shorter (${share}%).${n.critical ? " It is on the critical path." : ""}`;
  const show = el("button", { class: "linkish", text: "Show this step", attrs: { type: "button" } });
  show.addEventListener("click", () => {
    selectedStep = n.key;
    showView("steps");
  });
  headline.replaceChildren(text, " ", show);
}

// Group by and metric controls.
const stepsGroup = byId<SjToggleGroup>("steps-group");
stepsGroup.label = "Group steps by";
const stepsMetric = byId<SjToggleGroup>("steps-metric");
stepsMetric.label = "Main number";
stepsMetric.options = [
  { value: "total", label: "Total time" },
  { value: "p95", label: "p95" },
  { value: "calls", label: "Calls" },
];
stepsMetric.value = [metric];
stepsMetric.addEventListener("selection-change", (event) => {
  const v = event.detail.value[0] as Metric | undefined;
  if (v) metric = v;
  renderSteps();
});
const groupKeys = new Map<string, GroupBy>();
let lastGroupOptions = "";
stepsGroup.addEventListener("selection-change", (event) => {
  const g = groupKeys.get(event.detail.value[0] ?? "");
  if (g) groupBy = g;
  updateSteps(true);
});
const instancesGroupToggle = byId<SjToggleGroup>("instances-group");
instancesGroupToggle.label = "Group instances by";
const instancesKeys = new Map<string, string>();
let lastInstanceOptions = "";
instancesGroupToggle.addEventListener("selection-change", (event) => {
  instancesGroup = instancesKeys.get(event.detail.value[0] ?? "") ?? "status";
  renderSteps();
});
const instancesSelect = byId<HTMLSelectElement>("instances-step");
let lastInstanceSteps = "";
instancesSelect.addEventListener("change", () => {
  if (instancesSelect.value === "all") instancesStep = "all";
  else {
    instancesStep = "selected";
    selectedStep = instancesSelect.value;
  }
  renderSteps();
});

function updateStepControls(model: StepModel): void {
  const groups: [string, GroupBy][] = [
    ["Collection", "collection"],
    ...(simple ? [] : ([["Wave", "wave"], ...model.attributes.slice(0, 20).map((a): [string, GroupBy] => [stepName(a), `attr:${a}`])] as [string, GroupBy][])),
  ];
  const json = JSON.stringify(groups);
  if (json !== lastGroupOptions) {
    lastGroupOptions = json;
    groupKeys.clear();
    stepsGroup.options = groups.map(([label, g], i) => {
      groupKeys.set(`g${i}`, g);
      return { value: `g${i}`, label };
    });
  }
  const current = [...groupKeys].find(([, g]) => g === effectiveGroup())?.[0];
  stepsGroup.value = current ? [current] : ["g0"];

  const node = instancesStep === "all" ? undefined : resolveSelected(model, selectedStep) ?? model.nodes[0];
  const attrs = new Set<string>();
  for (const id of node ? node.tasks : []) for (const a of Object.keys(store.calls.get(id)?.attrs ?? {})) attrs.add(a);
  if (!node) for (const a of model.attributes) attrs.add(a);
  const inst: [string, string][] = [["Status", "status"], ...(node ? [] : ([["Step", "step"]] as [string, string][])), ...[...attrs].slice(0, 20).map((a): [string, string] => [stepName(a), `attr:${a}`])];
  const instJson = JSON.stringify(inst);
  if (instJson !== lastInstanceOptions) {
    lastInstanceOptions = instJson;
    instancesKeys.clear();
    instancesGroupToggle.options = inst.map(([label, g], i) => {
      instancesKeys.set(`i${i}`, g);
      return { value: `i${i}`, label };
    });
    if (!inst.some(([, g]) => g === instancesGroup)) instancesGroup = "status";
  }
  instancesGroupToggle.value = [[...instancesKeys].find(([, g]) => g === instancesGroup)?.[0] ?? "i0"];
  const stepOptions: [string, string][] = [["all", "Every step"], ...model.nodes.map((n): [string, string] => [n.key, `${n.collection} · ${n.name}`])];
  const stepJson = JSON.stringify(stepOptions);
  if (stepJson !== lastInstanceSteps) {
    lastInstanceSteps = stepJson;
    instancesSelect.replaceChildren(...stepOptions.map(([value, label]) => el("option", { text: label, attrs: { value } })));
  }
  instancesSelect.value = node ? node.key : "all";
}

byId<HTMLSelectElement>("run-pick").addEventListener("change", async (event) => {
  const id = (event.target as HTMLSelectElement).value;
  if (id.startsWith("__") || id === session?.id) return;
  const run = await runStore.get(id);
  if (run) openRun(run, activeView === "runs" ? "steps" : activeView);
});
byId<HTMLSelectElement>("compare-pick").addEventListener("change", (event) => {
  compareChoice = (event.target as HTMLSelectElement).value;
  renderSteps();
});

const simpleSwitch = byId<SjSwitch>("simple-mode");
function applySimple(on: boolean): void {
  simple = on;
  simpleSwitch.checked = on;
  document.body.classList.toggle("simple", on);
  try {
    localStorage.setItem(SIMPLE_KEY, on ? "1" : "0");
  } catch {
    // Private mode: the choice lasts until the page closes.
  }
  viewTabs.items = VIEW_ITEMS.filter((v) => !(on && v.dev)).map(({ value, label }) => ({ value, label }));
  viewTabs.value = activeView;
  byId<SjStat>("stat-chain").setAttribute("label", on ? "Whole run" : "Critical path");
  byId<SjSwitch>("critical-only").textContent = on ? "Longest chain only" : "Critical path only";
  runsPanel.setSimple(on);
  stepsRenderKey = "";
  if (on && VIEW_ITEMS.some((v) => v.dev && v.value === activeView)) showView("large");
  else updateSteps(true);
  tabs.items = SOURCE_ITEMS.filter((s) => !(on && s.dev)).map(({ value, label }) => ({ value, label }));
  if (on && tabs.value === "simulate") showTab("replay");
  else tabs.value = tabs.value || "replay";
}
simpleSwitch.addEventListener("switch-change", (event) => applySimple(event.detail.checked));

// ---------------------------------------------------------------- sources

let sim: Simulation | null = null;
let simRunning = false;
let simClock = 0;
const SIM_SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
let simSpeed = 4;

let replay: Replay | null = null;
let replayPlaying = false;
let replaySpeed = 1;
let scrubbing = false;

/** Who is signed in. Not "session", which is the run that is being recorded. */
const account = new Account();
void showAccount(byId("account"), account);

const live = new LiveConnection({
  events: (events) => apply(events),
  errors: (errors) => showErrors(byId("live-errors"), errors),
  status: (status, detail) => {
    byId("live-status").textContent = detail;
    liveNote = detail;
    const connected = status === "open" || status === "connecting";
    byId<HTMLButtonElement>("live-connect").disabled = connected;
    byId<HTMLButtonElement>("live-disconnect").disabled = !connected;
    liveOpen = connected;
    if (!connected && session?.source === "live") void saveSession();
    // Without events nothing else redraws the head.
    arrange.tick();
  },
}, account);
let liveOpen = false;
/** How the live connection is going, in words. */
let liveNote = "";
/** Resources in the replay being played (the whole run, before it has all played). */
let replayTotal = 0;

/** What the run tools play now, for the Runs list's "Running now" and the run head. */
function nowRunning(): NowRunning | null {
  const playing = replay !== null && replayPlaying && !replay.finished;
  if (!session && !liveOpen && !playing) return null;
  const s = store.stats;
  return {
    // A stream is a run like any other once it has ended and is saved.
    runId: session?.source === "live" && !session.saved ? undefined : session?.id,
    // A stream says what it runs; until then, where it comes from.
    name: (session?.source === "live" ? store.info.name : undefined) ?? session?.name ?? store.info.name ?? "Live stream",
    action: store.info.action === "destroy" ? "destroy" : "arrange",
    playing: playing || liveOpen,
    live: liveOpen || session?.source === "live",
    waiting: session?.source === "live" && s.resources === 0 ? liveNote : undefined,
    resources: s.resources,
    total: replay && session?.source !== "live" ? replayTotal : undefined,
    inFlight: s.inFlight,
    byState: { ...s.byState },
    settled: store.info.action === "destroy" ? s.byState.deleted + s.byState.failed : s.byState.done + s.byState.deleted + s.byState.failed,
  };
}

// ---------------------------------------------------------------- runs

const runStore: RunStore = IndexedDbRunStore.available() ? new IndexedDbRunStore() : new MemoryRunStore();
const runsPanel = new RunsPanel(runStore, {
  open: (run) => openRun(run),
  status: (text) => runsStatus(text),
  changed: (runs) => {
    savedRuns = runs;
    stepsRenderKey = "";
    renderSteps();
  },
});

/** The run being built now; it is saved when it ends (a simulation finishes, a stream closes, a log is loaded). */
interface Session {
  id: string;
  source: RunSource;
  name: string;
  scenario?: string;
  settings?: Record<string, number>;
  /** The stream's address (live). */
  url?: string;
  /** A loaded log's own events (the store only has what has been played so far). */
  events?: GraphEvent[];
  saved: boolean;
}
let session: Session | null = null;

function runsStatus(text: string): void {
  byId("runs-status").textContent = text;
}

function newRunId(): string {
  return crypto.randomUUID ? crypto.randomUUID() : `run-${Date.now().toString(36)}`;
}

function beginSession(s: Omit<Session, "id" | "saved"> & { id?: string }): void {
  session = { ...s, id: s.id ?? newRunId(), saved: false };
}

/** Saves (or updates) the current run. */
async function saveSession(): Promise<void> {
  const s = session;
  if (!s) return;
  const events = s.events ?? store.log;
  if (!events.length) return;
  s.saved = true;
  // A stream says what it is while it runs: an arrange or destroy run keeps its name and its place in the list.
  const info = s.source === "live" && !s.scenario ? events.find((e) => e.event === "run.info") : undefined;
  if (info?.event === "run.info") {
    if (info.name) s.name = info.name;
    if (info.action) s.scenario = `${info.action}:${info.arrangement ?? ""}`;
  }
  try {
    // A worker's run may be from days ago: it keeps its own time.
    const began = s.source === "live" && savedRunId(s.url ?? "") ? events[0].ts : undefined;
    const createdAt = began !== undefined && began > 1e12 ? new Date(began).toISOString() : undefined;
    const run = makeRun({ id: s.id, name: s.name, createdAt, source: s.source, events: [...events], scenario: s.scenario, settings: s.settings });
    await runStore.put(run);
    runsStatus(`Saved "${run.name}".`);
    for (const key of [...totalsCache.keys()]) if (key.startsWith(`${run.id}|`)) totalsCache.delete(key);
    if (activeView === "runs") await runsPanel.refresh();
    else await refreshSavedRuns();
    await arrange.runsSaved(run.id);
  } catch (error) {
    s.saved = false;
    runsStatus(`The run could not be saved: ${(error as Error).message}`);
  }
}

/** Ends the current run, saving it first if it was not saved yet (a simulation stopped halfway, for example). */
function finishSession(): void {
  if (session && !session.saved) {
    if (session.source === "simulated" && sim && !sim.done) session.name += " (stopped)";
    void saveSession();
  }
  session = null;
}

function simulationName(scenario: Scenario, settings: SimSettings, params: Record<string, number>): string {
  const changed = (scenario.params ?? [])
    .filter((p) => params[p.key] !== undefined && params[p.key] !== p.value)
    .map((p) => `${p.label.replace(/ \(.*\)$/, "").toLowerCase()} ${number(params[p.key])}`);
  const parts = [...changed.slice(0, 4), `concurrency ${settings.concurrency}`];
  if (settings.seed !== 1) parts.push(`seed ${settings.seed}`);
  return `${scenario.name}: ${parts.join(", ")}`;
}

/**
 * Shows a saved run and opens a view (the live graph by default): at its end, ready to replay, or (`play`, a request
 * just received) from the start, playing in real time so the calls in flight can be watched.
 */
function openRun(run: StoredRun, viewName: ViewName = "large", play = false): void {
  loadLog(sortByTime([...run.events]), [], run.name, { run, realTime: play });
  if (!play && replay) applyStep(replay.seek(replay.end));
  setReplayPlaying(play);
  updateReplayStatus();
  runsStatus(`Opened "${run.name}".`);
  updateTiming(true);
  showView(viewName);
}

byId("run-save").addEventListener("click", () => {
  if (!store.log.length) {
    runsStatus("The graph is empty: run a simulation, load a log or connect to a stream first.");
    return;
  }
  if (!session) beginSession({ source: store.info.source ?? "live", name: store.info.name ?? `Graph of ${new Date().toLocaleString()}` });
  if (session) session.saved = false;
  void saveSession();
});

byId<HTMLInputElement>("run-import").addEventListener("change", async (event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const result = parseRunFile(await file.text(), file.name);
  if (!result.ok) {
    runsStatus(`${file.name}: ${result.error}.`);
    return;
  }
  await runStore.put(result.run);
  await runsPanel.refresh();
  openRun(result.run);
  runsStatus(`Imported "${result.run.name}": ${number(result.run.eventCount)} events${result.errors.length ? `, ${result.errors.length} line(s) skipped` : ""}.`);
});

function apply(events: readonly GraphEvent[]): void {
  store.applyAll(events);
  uiDirty = true;
}

function applyStep(step: Step): void {
  if (step.reset) {
    store.clear();
    store.takeChanges();
    view.graph.clear();
    if (selected && !step.events.length) select(null);
  }
  apply(step.events);
  if (step.reset) {
    view.rebuild();
    hierarchy.markDirty();
    store.takeChanges();
    if (selected && !store.resources.has(selected)) select(null);
    detailsDirty = true;
  }
}

/** Throws the whole graph away. */
function clearAll(): void {
  store.clear();
  store.takeChanges();
  view.reset();
  hierarchy.reset();
  hierarchy.update(true);
  select(null);
  highlight(null);
  byId("clear-highlight").hidden = true;
  // The next run can have just as many events: the timeline and steps are versioned by event count, so start over.
  timing = null;
  steps = null;
  stepsRenderKey = "";
  uiDirty = true;
}

// ---------------------------------------------------------------- frame loop

let lastFrame = performance.now();
let lastUi = 0;
let uiDirty = true;
let detailsDirty = false;

function frame(now: number): void {
  // A slow or throttled frame still moves time on, up to a quarter second at once.
  const dt = Math.min(now - lastFrame, 250);
  lastFrame = now;
  if (sim && simRunning) {
    simClock += dt * simSpeed;
    apply(sim.drainUntil(simClock));
    if (sim.done) {
      simRunning = false;
      updateSimButtons();
      if (session?.source === "simulated" && !session.saved) void saveSession();
    }
  }
  if (replay && replayPlaying && !scrubbing) {
    applyStep(replay.advance(dt, replaySpeed));
    if (replay.finished) setReplayPlaying(false);
  }
  const changes = store.takeChanges();
  if (changes.addedNodes.length || changes.changedNodes.length || changes.addedEdges.length) {
    view.sync(changes);
    hierarchy.markDirty();
    uiDirty = true;
    if (selected && !detailsDirty)
      detailsDirty =
        changes.changedNodes.includes(selected) || changes.addedEdges.some((e) => e.from === selected || e.to === selected);
  }
  if (activeView === "hierarchy" && hierarchy.update()) updateCollapse();
  if (activeView === "events") eventsView.update();
  if (now - lastUi > 250 && (uiDirty || simRunning || replayPlaying)) {
    lastUi = now;
    uiDirty = false;
    updateUi();
  }
  if (!timing || timing.version !== store.stats.events) updateTiming();
  updateSteps();
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- counters, filters, details

const statResources = byId<SjStat>("stat-resources");
const statInflight = byId<SjStat>("stat-inflight");
const statDone = byId<SjStat>("stat-done");
const statFailed = byId<SjStat>("stat-failed");
const statThroughput = byId<SjStat>("stat-throughput");
const statChain = byId<SjStat>("stat-chain");

function updateUi(): void {
  const s = store.stats;
  statResources.setAttribute("value", String(s.resources));
  statResources.setAttribute("note", `${number(s.edges)} edges · depth ${s.maxDepth}`);
  statInflight.setAttribute("value", String(s.inFlight));
  statInflight.setAttribute("note", `peak ${number(s.peakInFlight)} · ${number(s.callsStarted)} started`);
  statDone.setAttribute("value", String(s.succeeded));
  const destroying = store.info.action === "destroy";
  document.body.classList.toggle("destroy-run", destroying);
  statDone.setAttribute("note", destroying ? `${number(s.byState.deleted)} resources deleted` : `${number(s.byState.done)} resources done`);
  statFailed.setAttribute("value", String(s.failed));
  statFailed.setAttribute("note", `${number(s.retries)} retries`);
  const tp = store.throughput();
  statThroughput.setAttribute("value", tp >= 100 ? String(Math.round(tp)) : tp.toFixed(1));
  byId("graph-empty").hidden = s.resources > 0 || PAGE_VIEWS.includes(activeView);
  updateFilters();
  if (activeView === "hierarchy") updateCollapse();
  if (detailsDirty) {
    detailsDirty = false;
    showDetails();
  }
  updateSimStatus();
  updateReplayStatus();
  if (live.connected) byId("live-status").dataset.count = String(live.received);
  arrange.tick();
}

const stateFilter = byId<SjToggleGroup>("state-filter");
const typeFilter = byId<SjToggleGroup>("type-filter");
let shownStates = new Set<ResourceState>(RESOURCE_STATES);
let chosenTypes = new Set<string>();
const typeKeys = new Map<string, string>();
let lastStateOptions = "";
let lastTypeOptions = "";

stateFilter.label = "States shown";
stateFilter.multiple = true;
stateFilter.allowEmpty = true;
typeFilter.label = "Types (none chosen shows all)";
typeFilter.multiple = true;
typeFilter.allowEmpty = true;

function typeKey(type: string): string {
  let key = typeKeys.get(type);
  if (!key) {
    key = `t${typeKeys.size}`;
    typeKeys.set(type, key);
  }
  return key;
}

function updateFilters(): void {
  const s = store.stats;
  const stateOptions = RESOURCE_STATES.map((state) => ({ value: state, label: STATE_LABELS[state], count: s.byState[state] }));
  const stateJson = JSON.stringify(stateOptions);
  if (stateJson !== lastStateOptions) {
    lastStateOptions = stateJson;
    stateFilter.options = stateOptions;
    stateFilter.value = [...shownStates];
  }
  // At most 50 types fit the toggle group; the rest are always shown.
  const types = [...s.byType.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 50);
  const typeOptions = types.map(([type, count]) => ({ value: typeKey(type), label: type, count }));
  const typeJson = JSON.stringify(typeOptions);
  if (typeJson !== lastTypeOptions) {
    lastTypeOptions = typeJson;
    typeFilter.options = typeOptions;
    typeFilter.value = types.filter(([type]) => chosenTypes.has(type)).map(([type]) => typeKey(type));
    typeFilter.hidden = typeOptions.length === 0;
  }
}

function applyFilter(): void {
  const allStates = shownStates.size === RESOURCE_STATES.length;
  const filter =
    allStates && chosenTypes.size === 0
      ? null
      : (r: ResourceRecord) => shownStates.has(r.state) && (chosenTypes.size === 0 || chosenTypes.has(r.type));
  view.setFilter(filter);
  hierarchy.setFilter(filter);
}

stateFilter.addEventListener("selection-change", (event) => {
  shownStates = new Set(event.detail.value as ResourceState[]);
  applyFilter();
});
typeFilter.addEventListener("selection-change", (event) => {
  const byKey = new Map([...typeKeys].map(([type, key]) => [key, type]));
  chosenTypes = new Set(event.detail.value.map((key) => byKey.get(key)).filter((t): t is string => t !== undefined));
  applyFilter();
});

const detailsPanel = byId("details");

function select(id: string | null): void {
  selected = id;
  view.select(id);
  hierarchy.select(id);
  waterfall.select(id);
  eventsView.select(id);
  showDetails();
}

function showDetails(): void {
  renderDetails(detailsPanel, store, selected, {
    select,
    focus: (id) => {
      view.focus(id);
      followSwitch.checked = false;
    },
    highlight: (ids) => highlight(ids),
    close: () => select(null),
  });
}

function highlight(ids: string[] | null): void {
  view.highlight(ids);
  hierarchy.highlight(ids);
  byId("clear-highlight").hidden = ids === null;
}

statChain.addEventListener("click", (event) => {
  event.preventDefault();
  showCriticalPath();
});
byId("clear-highlight").addEventListener("click", () => highlight(null));

// ---------------------------------------------------------------- graph tools

const followSwitch = byId<SjSwitch>("follow");
followSwitch.addEventListener("switch-change", (event) => {
  view.follow = event.detail.checked;
  if (view.follow) view.fit(true);
});
graphBox.addEventListener("follow-change", () => {
  followSwitch.checked = false;
});
byId("fit").addEventListener("click", () => (activeView === "hierarchy" ? hierarchy.fit() : view.fit(true)));
byId("clear").addEventListener("click", () => {
  stopSimulation();
  finishSession();
  setReplayPlaying(false);
  replay = null;
  byId("player").hidden = true;
  clearAll();
});
byId("download").addEventListener("click", () => {
  if (!store.log.length) return;
  const blob = new Blob([toNdjson(store.log)], { type: "application/x-ndjson" });
  const a = el("a", { attrs: { href: URL.createObjectURL(blob), download: `resource-graph-${new Date().toISOString().slice(0, 19).replace(/:/g, "")}.ndjson` } });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

const darkSwitch = byId<SjSwitch>("dark-mode");
darkSwitch.checked = document.body.dataset.sjMode === "dark";
darkSwitch.addEventListener("switch-change", (event) => {
  document.body.dataset.sjMode = event.detail.checked ? "dark" : "light";
  view.setPalette(readPalette());
  hierarchy.setPalette(readPalette());
  waterfall.setPalette(readPalette());
});

// ---------------------------------------------------------------- source tabs

const tabs = byId<SjTabs>("source-tabs");
tabs.label = "Source";
tabs.idPrefix = "src";
// Playback of the opened run, a runner's live stream, and (for developers) the generic script simulator.
const SOURCE_ITEMS: { value: string; label: string; dev?: boolean }[] = [
  { value: "replay", label: "Playback" },
  { value: "live", label: "Live" },
  { value: "simulate", label: "Script", dev: true },
];
tabs.items = SOURCE_ITEMS.map(({ value, label }) => ({ value, label }));
tabs.value = "replay";
tabs.addEventListener("tab-change", (event) => showTab(event.detail.value));

function showTab(value: string): void {
  tabs.value = value;
  for (const name of ["simulate", "replay", "live"]) byId(`src-${name}`).hidden = name !== value;
}

// ---------------------------------------------------------------- simulator

type KnobKey = Exclude<keyof SimSettings, "seed"> | "speed";
interface Knob {
  key: KnobKey;
  label: string;
  min: number;
  max: number;
  step: number;
  /** Changes a running simulation straight away (the others apply at the next Start). */
  live: boolean;
  show(value: number): string;
}

const KNOBS: Knob[] = [
  { key: "speed", label: "Speed", min: 0, max: SIM_SPEEDS.length - 1, step: 1, live: true, show: (i) => `×${SIM_SPEEDS[i]}` },
  { key: "concurrency", label: "Concurrency", min: 1, max: 256, step: 1, live: true, show: (v) => `${v} calls at once` },
  { key: "latencyMs", label: "Latency", min: 10, max: 3000, step: 10, live: true, show: (v) => `${v} ms` },
  { key: "failureRate", label: "Failure rate", min: 0, max: 50, step: 1, live: true, show: (v) => `${v}%` },
  { key: "maxRetries", label: "Retries", min: 0, max: 5, step: 1, live: true, show: (v) => `${v}` },
  { key: "fanOut", label: "Fan-out", min: 1, max: 12, step: 1, live: false, show: (v) => `${v}` },
  { key: "maxNodes", label: "Max nodes", min: 50, max: 20000, step: 50, live: false, show: (v) => number(v) },
];

const knobRanges = new Map<KnobKey, { range: SjRange; output: HTMLOutputElement; knob: Knob; box: HTMLElement }>();
const knobBox = byId("knobs");
for (const knob of KNOBS) {
  const output = el("output");
  const range = el("sj-range") as SjRange;
  const label = el("div", { class: "knob-label" }, el("span", { text: knob.label + (knob.live ? "" : " (on Start)") }), output);
  const box = el("div", { class: "knob" }, label, range);
  knobBox.append(box);
  range.label = knob.label;
  range.min = knob.min;
  range.max = knob.max;
  range.step = knob.step;
  knobRanges.set(knob.key, { range, output, knob, box });
  range.addEventListener("value-input", (event) => onKnob(knob, (event as CustomEvent<{ value: number }>).detail.value));
  range.addEventListener("value-change", (event) => onKnob(knob, event.detail.value));
}

function setKnob(key: KnobKey, value: number): void {
  const entry = knobRanges.get(key);
  if (!entry) return;
  entry.range.value = value;
  entry.output.textContent = entry.knob.show(entry.range.value);
  entry.range.valueText = entry.output.textContent;
}

function knobValue(key: KnobKey): number {
  return knobRanges.get(key)?.range.value ?? 0;
}

function onKnob(knob: Knob, value: number): void {
  setKnob(knob.key, value);
  if (knob.key === "speed") {
    simSpeed = SIM_SPEEDS[value] ?? 1;
    return;
  }
  if (knob.live && sim) {
    const settings = sim.settings as SimSettings;
    settings[knob.key as keyof SimSettings] = knob.key === "failureRate" ? value / 100 : value;
  }
}

function readSettings(): SimSettings {
  const seed = Number(byId<HTMLInputElement>("seed").value);
  return {
    concurrency: knobValue("concurrency"),
    latencyMs: knobValue("latencyMs"),
    failureRate: knobValue("failureRate") / 100,
    maxRetries: knobValue("maxRetries"),
    fanOut: knobValue("fanOut"),
    maxNodes: knobValue("maxNodes"),
    seed: Number.isFinite(seed) && seed > 0 ? Math.floor(seed) : 1,
  };
}

function showSettings(settings: SimSettings): void {
  setKnob("concurrency", settings.concurrency);
  setKnob("latencyMs", settings.latencyMs);
  setKnob("failureRate", Math.round(settings.failureRate * 100));
  setKnob("maxRetries", settings.maxRetries);
  setKnob("fanOut", settings.fanOut);
  setKnob("maxNodes", settings.maxNodes);
  byId<HTMLInputElement>("seed").value = String(settings.seed);
}

const scenarioToggle = byId<SjToggleGroup>("scenario");
scenarioToggle.label = "Scenario";
scenarioToggle.allowEmpty = false;
scenarioToggle.options = SCENARIOS.map((s) => ({ value: s.id, label: s.name }));
let scenarioId = SCENARIOS[0].id;
scenarioToggle.value = [scenarioId];
scenarioToggle.addEventListener("selection-change", (event) => chooseScenario(event.detail.value[0] ?? scenarioId));

function chooseScenario(id: string): void {
  const scenario = SCENARIOS.find((s) => s.id === id);
  if (!scenario) return;
  scenarioId = id;
  scenarioToggle.value = [id];
  byId("scenario-description").textContent = scenario.description;
  showSettings({ ...DEFAULT_SETTINGS, ...scenario.defaults, seed: readSettings().seed || 1 });
  for (const [key, entry] of knobRanges) entry.box.hidden = key !== "speed" && !!scenario.knobs && !scenario.knobs.includes(key);
  renderParams(scenario);
}

/** The scenario's own knobs, remembered per scenario while the page is open. */
const paramValues = new Map<string, number>();
const paramRanges = new Map<string, { range: SjRange; output: HTMLOutputElement }>();
const PARAM_GROUPS: [ScenarioParam["group"], string][] = [
  ["counts", "How many"],
  ["latency", "Latency per kind"],
  ["batch", "Batch calls"],
  ["other", "More"],
];

function renderParams(scenario: Scenario): void {
  const box = byId("scenario-params");
  box.replaceChildren();
  paramRanges.clear();
  const params = scenario.params ?? [];
  for (const [group, title] of PARAM_GROUPS) {
    const list = params.filter((p) => p.group === group);
    if (!list.length) continue;
    const details = el("details", {}, el("summary", { text: `${title} (on Start)` }));
    details.open = group === "counts";
    box.append(details);
    for (const p of list) {
      const output = el("output");
      const range = el("sj-range") as SjRange;
      details.append(el("div", { class: "knob" }, el("div", { class: "knob-label" }, el("span", { text: p.label }), output), range));
      range.label = p.label;
      range.min = p.min;
      range.max = p.max;
      range.step = p.step;
      const show = (value: number) => {
        range.value = value;
        output.textContent = number(range.value);
        range.valueText = output.textContent;
        paramValues.set(`${scenario.id}.${p.key}`, range.value);
      };
      show(paramValues.get(`${scenario.id}.${p.key}`) ?? p.value);
      range.addEventListener("value-input", (event) => show((event as CustomEvent<{ value: number }>).detail.value));
      range.addEventListener("value-change", (event) => show(event.detail.value));
      paramRanges.set(p.key, { range, output });
    }
  }
}

function readParams(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, { range }] of paramRanges) out[key] = range.value;
  return out;
}

function setParam(key: string, value: number): void {
  const entry = paramRanges.get(key);
  if (!entry) return;
  entry.range.value = value;
  entry.output.textContent = number(entry.range.value);
  entry.range.valueText = entry.output.textContent;
  paramValues.set(`${scenarioId}.${key}`, entry.range.value);
}

function startSimulation(overrides: Partial<SimSettings> = {}): void {
  const scenario = SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0];
  setReplayPlaying(false);
  finishSession();
  clearAll();
  const params = readParams();
  sim = new Simulation(scenario, { ...readSettings(), ...overrides }, Date.now(), params);
  beginSession({
    source: "simulated",
    name: simulationName(scenario, sim.settings, params),
    scenario: scenario.id,
    settings: { ...sim.settings, ...sim.params },
  });
  showSettings(sim.settings);
  simClock = 0;
  simRunning = true;
  view.follow = true;
  followSwitch.checked = true;
  updateSimButtons();
}

function stopSimulation(): void {
  simRunning = false;
  updateSimButtons();
}

function updateSimButtons(): void {
  const pause = byId<HTMLButtonElement>("sim-pause");
  pause.disabled = !sim || sim.done;
  pause.textContent = simRunning || !sim || sim.done ? "Pause" : "Resume";
  byId("sim-start").textContent = sim ? "Start again" : "Start";
  updateSimStatus();
}

function updateSimStatus(): void {
  const status = byId("sim-status");
  if (!sim) {
    status.textContent = "";
    return;
  }
  const state = sim.done ? "Finished" : simRunning ? "Running" : "Paused";
  status.textContent = `${state} · ${sim.scenario.name} · ${duration(sim.now)} simulated · ${number(sim.inFlight)} in flight · ${number(sim.queued)} queued${sim.waiting ? ` · ${number(sim.waiting)} waiting for dependencies` : ""}`;
}

byId("sim-start").addEventListener("click", () => startSimulation());
byId("sim-pause").addEventListener("click", () => {
  if (!sim || sim.done) return;
  simRunning = !simRunning;
  updateSimButtons();
});
byId("sim-instant").addEventListener("click", () => {
  if (!sim || sim.done || !simRunning) startSimulation();
  if (!sim) return;
  apply(sim.runToEnd());
  simClock = sim.now;
  simRunning = false;
  updateSimButtons();
  if (session?.source === "simulated" && !session.saved) void saveSession();
});

// ---------------------------------------------------------------- replay

const scrubber = byId<SjRange>("scrubber");
scrubber.label = "Replay position";
const speedToggle = byId<SjToggleGroup>("replay-speed");
speedToggle.label = "Replay speed";
speedToggle.allowEmpty = false;
speedToggle.options = SPEEDS.map((s) => ({ value: `x${String(s).replace(".", "_")}`, label: `×${s}` }));
speedToggle.value = ["x1"];
speedToggle.addEventListener("selection-change", (event) => {
  const value = event.detail.value[0];
  if (value) replaySpeed = Number(value.slice(1).replace("_", "."));
});

/** `run`: an opened saved run (not saved again); `save: false`: replaying what is already in the graph. */
function loadLog(events: GraphEvent[], errors: LineError[], what: string, options: { run?: StoredRun; save?: boolean; realTime?: boolean } = {}): void {
  const status = byId("log-status");
  showErrors(byId("log-errors"), errors);
  if (!events.length) {
    status.textContent = `${what}: no events could be read.`;
    return;
  }
  stopSimulation();
  const keep = options.save === false ? session : null;
  finishSession();
  clearAll();
  if (options.run) session = { id: options.run.id, source: options.run.source, name: options.run.name, events, saved: true };
  else if (keep) session = keep;
  else {
    const info = events.find((e) => e.event === "run.info");
    beginSession({ source: "replayed", name: info?.event === "run.info" && info.name ? `${info.name} (${what})` : what, events });
    void saveSession();
  }
  replay = new Replay(events);
  // What the whole run settles: every resource, or for a destroy only what it deletes (what it leaves stays done).
  const deletes = new Set(events.flatMap((e) => (e.event === "call.started" && e.action === "delete" ? (e.resources ?? (e.resource ? [e.resource] : [])) : [])));
  replayTotal = deletes.size || new Set(events.flatMap((e) => (e.event === "resource.discovered" ? [e.id] : []))).size;
  scrubber.min = 0;
  scrubber.max = Math.max(1, replay.duration);
  scrubber.step = Math.max(1, Math.round(replay.duration / 2000));
  scrubber.value = 0;
  byId("player").hidden = false;
  status.textContent = `${what}: ${number(events.length)} events over ${duration(replay.duration)}${errors.length ? `, ${errors.length} line(s) skipped` : ""}.`;
  view.follow = true;
  followSwitch.checked = true;
  // Pick a speed that plays the whole log in about half a minute; a run just received plays in real time (or faster when long).
  const fitted = SPEEDS.find((s) => replay && replay.duration / s <= 30_000) ?? SPEEDS[SPEEDS.length - 1];
  const fit = options.realTime ? Math.max(1, fitted) : fitted;
  replaySpeed = fit;
  speedToggle.value = [`x${String(fit).replace(".", "_")}`];
  setReplayPlaying(true);
}

function setReplayPlaying(playing: boolean): void {
  replayPlaying = playing && replay !== null;
  byId("replay-play").textContent = replayPlaying ? "Pause" : replay?.finished ? "Play again" : "Play";
}

function updateReplayStatus(): void {
  if (!replay) return;
  const at = Math.max(0, replay.time - replay.start);
  if (!scrubbing) scrubber.value = at;
  scrubber.valueText = `${duration(at)} of ${duration(replay.duration)}`;
  byId("replay-time").textContent = `${duration(at)} of ${duration(replay.duration)} · event ${number(replay.applied)} of ${number(replay.events.length)}`;
}

byId("log-load").addEventListener("click", () => {
  const { events, errors } = parseNdjson(byId<HTMLTextAreaElement>("log-text").value);
  loadLog(events, errors, "Pasted log");
});
byId<HTMLInputElement>("log-file").addEventListener("change", async (event) => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const { events, errors } = parseNdjson(await file.text());
  loadLog(events, errors, file.name);
  input.value = "";
});
byId("log-sample").addEventListener("click", async () => {
  const response = await fetch("/examples/sample.ndjson");
  const { events, errors } = parseNdjson(await response.text());
  loadLog(events, errors, "Sample log");
});
byId("log-current").addEventListener("click", () => {
  if (!store.log.length) {
    byId("log-status").textContent = "The graph is empty: run a simulation or load a log first.";
    return;
  }
  loadLog(sortByTime([...store.log]), [], "Current graph", { save: false });
});
byId("replay-play").addEventListener("click", () => {
  if (!replay) return;
  if (replay.finished && !replayPlaying) applyStep(replay.rewind());
  setReplayPlaying(!replayPlaying);
});
byId("replay-restart").addEventListener("click", () => {
  if (!replay) return;
  applyStep(replay.rewind());
  setReplayPlaying(true);
});
scrubber.addEventListener("value-input", (event) => {
  if (!replay) return;
  scrubbing = true;
  applyStep(replay.seek(replay.start + (event as CustomEvent<{ value: number }>).detail.value));
  updateReplayStatus();
});
scrubber.addEventListener("value-change", (event) => {
  if (!replay) return;
  applyStep(replay.seek(replay.start + event.detail.value));
  scrubbing = false;
  setReplayPlaying(replayPlaying);
  updateReplayStatus();
});

function showErrors(list: HTMLElement, errors: LineError[]): void {
  list.replaceChildren(
    ...errors.slice(0, 10).map((e) => el("li", { text: e.line ? `Line ${e.line}: ${e.error}` : e.error })),
    ...(errors.length > 10 ? [el("li", { text: `and ${errors.length - 10} more` })] : []),
  );
}

// ---------------------------------------------------------------- live

byId("live-connect").addEventListener("click", () => {
  const url = byId<HTMLInputElement>("live-url").value.trim();
  if (byId<SjSwitch>("live-clear").checked) {
    stopSimulation();
    setReplayPlaying(false);
    finishSession();
    clearAll();
  }
  let host = url;
  try {
    host = new URL(url).host || url;
  } catch {
    // Not a full address; LiveConnection says why.
  }
  if (!session || session.source !== "live") {
    finishSession();
    beginSession({ id: savedRunId(url) ?? undefined, source: "live", url, name: `Live from ${host} at ${new Date().toLocaleTimeString()}` });
  }
  showErrors(byId("live-errors"), []);
  live.connect(url);
});
byId("live-disconnect").addEventListener("click", () => live.disconnect());

// ---------------------------------------------------------------- console API

const api = createApi({
  store,
  sink: (events) => apply(events),
  clear: () => clearAll(),
  now: () => Date.now(),
  simulate(name, settings = {}) {
    if (!SCENARIOS.some((s) => s.id === name)) return false;
    chooseScenario(name);
    showTab("simulate");
    const overrides: Partial<SimSettings> = {};
    for (const [key, value] of Object.entries(settings)) {
      if (typeof value !== "number") continue;
      if (key in DEFAULT_SETTINGS) overrides[key as keyof SimSettings] = value;
      else setParam(key, value);
    }
    startSimulation(overrides);
    return true;
  },
  stopSimulation,
});
Object.assign(window, api);
console.info(HELP);

// ---------------------------------------------------------------- start

chooseScenario(scenarioId);
setKnob("speed", SIM_SPEEDS.indexOf(simSpeed));
showTab("replay");
applySimple(simple);
showView("large");
// Home is the Runs list (a first visit gets a simulated history); opening a run loads it into the run tools above.
const arrange = new ArrangeApp({
  runStore,
  session: account,
  async openRun(id, play) {
    const run = await runStore.get(id);
    if (run) openRun(run, "large", play);
  },
  runsChanged: () => refreshSavedRuns(),
  current: () => nowRunning(),
  liveEvents: () => store.log,
  showLive(url, connect) {
    showTab("live");
    if (url) byId<HTMLInputElement>("live-url").value = url;
    if (url && connect) {
      live.disconnect();
      byId<SjSwitch>("live-clear").checked = true;
      byId("live-connect").click();
      return;
    }
    byId<HTMLInputElement>("live-url").focus({ preventScroll: true });
  },
  showView: (name) => showView(name),
});
void arrange
  .start()
  .catch((error: Error) => console.error("Resource Graph could not start:", error))
  .then(() => refreshSavedRuns());
showDetails();
updateUi();
requestAnimationFrame(frame);

fetch("/version.json")
  .then((r) => (r.ok ? r.json() : null))
  .then((info: { version?: string; shortCommit?: string } | null) => {
    if (info?.version) byId("version").textContent = `v${info.version}${info.shortCommit ? ` · ${info.shortCommit}` : ""}`;
  })
  .catch(() => undefined);

// A tiny hook for checking the page by hand or from a test browser.
Object.assign(window, { resourceGraphDebug: { store, view, hierarchy, arrange } });
