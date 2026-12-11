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
import { makeRun, MemoryRunStore, parseRunFile, type RunStore, type StoredRun } from "./core/runs.ts";
import { Waterfall } from "./ui/waterfall.ts";
import { buildTimeline, criticalPath, impact, kindStats, type PathStep, type Timeline } from "./core/timing.ts";
import { LiveConnection } from "./ui/live.ts";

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

type ViewName = "large" | "hierarchy" | "waterfall" | "timing" | "runs";
let activeView: ViewName = "large";
const viewTabs = byId<SjTabs>("view-tabs");
viewTabs.label = "View";
viewTabs.idPrefix = "view";
viewTabs.items = [
  { value: "large", label: "Large graph" },
  { value: "hierarchy", label: "Hierarchy" },
  { value: "waterfall", label: "Waterfall" },
  { value: "timing", label: "Timing" },
  { value: "runs", label: "Runs" },
];
viewTabs.value = activeView;
viewTabs.addEventListener("tab-change", (event) => showView(event.detail.value as ViewName));

function showView(name: ViewName): void {
  activeView = name;
  viewTabs.value = name;
  const graphs = name === "large" || name === "hierarchy";
  graphBox.hidden = name !== "large";
  hierarchyBox.hidden = name !== "hierarchy";
  waterfallBox.hidden = name !== "waterfall";
  byId("timing").hidden = name !== "timing";
  byId("runs").hidden = name !== "runs";
  byId("graph-empty").hidden = name === "runs" || store.stats.resources > 0;
  byId("hierarchy-tools").hidden = name !== "hierarchy";
  byId("waterfall-tools").hidden = name !== "waterfall";
  for (const node of document.querySelectorAll<HTMLElement>(".graph-only")) node.hidden = !graphs;
  for (const node of document.querySelectorAll<HTMLElement>(".large-only")) node.hidden = name !== "large";
  for (const node of document.querySelectorAll<HTMLElement>(".hierarchy-only")) node.hidden = name !== "hierarchy";
  if (name === "hierarchy") {
    hierarchy.resize();
    hierarchy.update(true);
    updateCollapse();
  } else if (name === "large") view.refresh();
  else if (name === "runs") void runsPanel.refresh();
  else updateTiming(true);
}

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

const live = new LiveConnection({
  events: (events) => apply(events),
  errors: (errors) => showErrors(byId("live-errors"), errors),
  status: (status, detail) => {
    byId("live-status").textContent = detail;
    const connected = status === "open" || status === "connecting";
    byId<HTMLButtonElement>("live-connect").disabled = connected;
    byId<HTMLButtonElement>("live-disconnect").disabled = !connected;
    if (!connected && session?.source === "live") void saveSession();
  },
});

// ---------------------------------------------------------------- runs

const runStore: RunStore = IndexedDbRunStore.available() ? new IndexedDbRunStore() : new MemoryRunStore();
const runsPanel = new RunsPanel(runStore, { open: (run) => openRun(run), status: (text) => runsStatus(text) });

/** The run being built now; it is saved when it ends (a simulation finishes, a stream closes, a log is loaded). */
interface Session {
  id: string;
  source: RunSource;
  name: string;
  scenario?: string;
  settings?: Record<string, number>;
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

function beginSession(s: Omit<Session, "id" | "saved">): void {
  session = { ...s, id: newRunId(), saved: false };
}

/** Saves (or updates) the current run. */
async function saveSession(): Promise<void> {
  const s = session;
  if (!s) return;
  const events = s.events ?? store.log;
  if (!events.length) return;
  s.saved = true;
  try {
    const run = makeRun({ id: s.id, name: s.name, source: s.source, events: [...events], scenario: s.scenario, settings: s.settings });
    await runStore.put(run);
    runsStatus(`Saved "${run.name}".`);
    if (activeView === "runs") await runsPanel.refresh();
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

/** Shows a saved run: loads it into the player at its end, ready to replay, and opens the timing tab. */
function openRun(run: StoredRun): void {
  loadLog(sortByTime([...run.events]), [], run.name, { run });
  if (replay) applyStep(replay.seek(replay.end));
  setReplayPlaying(false);
  updateReplayStatus();
  runsStatus(`Opened "${run.name}".`);
  showView("timing");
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
  if (now - lastUi > 250 && (uiDirty || simRunning || replayPlaying)) {
    lastUi = now;
    uiDirty = false;
    updateUi();
  }
  if (!timing || timing.version !== store.stats.events) updateTiming();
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
  statDone.setAttribute("note", `${number(s.byState.done)} resources done`);
  statFailed.setAttribute("value", String(s.failed));
  statFailed.setAttribute("note", `${number(s.retries)} retries`);
  const tp = store.throughput();
  statThroughput.setAttribute("value", tp >= 100 ? String(Math.round(tp)) : tp.toFixed(1));
  byId("graph-empty").hidden = s.resources > 0 || activeView === "runs";
  updateFilters();
  if (activeView === "hierarchy") updateCollapse();
  if (detailsDirty) {
    detailsDirty = false;
    showDetails();
  }
  updateSimStatus();
  updateReplayStatus();
  if (live.connected) byId("live-status").dataset.count = String(live.received);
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
tabs.items = [
  { value: "simulate", label: "Simulate" },
  { value: "replay", label: "Replay" },
  { value: "live", label: "Live" },
];
tabs.value = "simulate";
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
function loadLog(events: GraphEvent[], errors: LineError[], what: string, options: { run?: StoredRun; save?: boolean } = {}): void {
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
  scrubber.min = 0;
  scrubber.max = Math.max(1, replay.duration);
  scrubber.step = Math.max(1, Math.round(replay.duration / 2000));
  scrubber.value = 0;
  byId("player").hidden = false;
  status.textContent = `${what}: ${number(events.length)} events over ${duration(replay.duration)}${errors.length ? `, ${errors.length} line(s) skipped` : ""}.`;
  view.follow = true;
  followSwitch.checked = true;
  // Pick a speed that plays the whole log in about half a minute.
  const fit = SPEEDS.find((s) => replay && replay.duration / s <= 30_000) ?? SPEEDS[SPEEDS.length - 1];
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
    beginSession({ source: "live", name: `Live from ${host} at ${new Date().toLocaleTimeString()}` });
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
showTab("simulate");
showView("large");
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
Object.assign(window, { resourceGraphDebug: { store, view, hierarchy } });
