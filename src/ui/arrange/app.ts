// The site around the run tools. Home is "Runs": the requests received (arrange or destroy), the one running now and
// the ways in. Opening a run shows it live in main.ts's run tools (graph, steps, waterfall, timing) with a head, the
// "Handed over" tab and the "Trend" tab. Authoring (arrangements, blueprint editor, insights) is "Later: authoring".
import { parseRunsHash, runsHash } from "../../core/arrange/address.ts";
import type { SjTabs } from "@sjoerdvanloon/ui";
import { nameTag, resolve, type Arrangement, type Block } from "../../core/arrange/blueprint.ts";
import {
  destroyRequest,
  exampleRequest,
  parseArrangeRequest,
  parseArrangeResult,
  planDestroy,
  planRequest,
  requestAction,
  resultFromEvents,
  type ArrangeRequest,
  type ArrangeResult,
  type RequestPlan,
} from "../../core/arrange/contract.ts";
import { simulateDestroy } from "../../core/arrange/destroy.ts";
import { noteChange, usersOf } from "../../core/arrange/edit.ts";
import { ARRANGE_PREFIX, arrangementOf, arrangeRun, isSimulatedHistory, latestRuns, noSeedAsked, pipelineSeries, seedHistory, shouldSeed } from "../../core/arrange/history.ts";
import { flakySteps, suggestions, type FlakyStep, type RecordedRun, type Suggestion } from "../../core/arrange/insights.ts";
import { actionOf, DESTROY_PREFIX, eventsFromResult } from "../../core/arrange/requests.ts";
import { emptyEnv, SimEnvironment, simulateArrangement, type EnvState } from "../../core/arrange/simulate.ts";
import { MemoryArrangeStore, type ArrangeStore } from "../../core/arrange/store.ts";
import { eventsFromTypedResult, isTyped, parseTypedRequest, parseTypedResult, simulateTyped, typedDestroyPlan, type TypedRequest } from "../../core/arrange/typed.ts";
import type { GraphEvent, ResourceState } from "../../core/events.ts";
import { makeRun, parseRunFile, type RunMeta, type RunStore, type StoredRun } from "../../core/runs.ts";
import { IndexedDbArrangeStore } from "../arrange-store-idb.ts";
import { byId } from "../dom.ts";
import type { Session } from "../session.ts";
import { ArrangementsPage } from "./arrangements-page.ts";
import { BlueprintPage } from "./blueprint-page.ts";
import { InsightsPage } from "./insights-page.ts";
import { RunPage } from "./run-page.ts";
import { RunsHome } from "./runs-home.ts";

export type PageName = "arrangements" | "blueprint" | "runs" | "insights";

export const PAGES: { value: PageName; label: string }[] = [
  { value: "runs", label: "Runs" },
  { value: "arrangements", label: "Arrangements" },
  { value: "blueprint", label: "Blueprint" },
  { value: "insights", label: "Insights" },
];

/** The pages for writing blueprints: later, behind one entry. */
export const AUTHORING: readonly PageName[] = ["arrangements", "blueprint", "insights"];

/** The run the run tools are playing now, or the open stream. */
export interface NowRunning {
  runId?: string;
  name: string;
  action: "arrange" | "destroy";
  /** Still playing (a replay that has not reached its end) or a stream that is open. */
  playing: boolean;
  live: boolean;
  /** A stream that sent nothing yet: how its connection is going. */
  waiting?: string;
  resources: number;
  /** How many resources the whole run has (a replay knows; a stream does not). */
  total?: number;
  /** Resources that reached their end state: done or failed (arrange), deleted or failed (destroy). */
  settled: number;
  inFlight: number;
  byState: Record<ResourceState, number>;
}

export interface ArrangeDeps {
  runStore: RunStore;
  /** Who is signed in: the online worker's runs need that. */
  session: Session;
  /** Loads a saved run into the run tools: from the start and playing (just received), or at its end. */
  openRun(id: string, play: boolean): Promise<void>;
  /** The run tools' list of saved runs changed. */
  runsChanged(): Promise<void>;
  current(): NowRunning | null;
  /** The events in the graph now (for a live stream). */
  liveEvents(): readonly GraphEvent[];
  /** Shows the Live source tab, ready to connect (with the stream's address filled in, when a link gave one), or connects. */
  showLive(url?: string, connect?: boolean): void;
  /** The run tools' view to show when a run opens. */
  showView(name: "large" | "handed" | "trend"): void;
}

/** What every page reads. */
export interface ArrangeState {
  arrangements: Arrangement[];
  blocks: Block[];
  /** Saved runs, newest first. */
  metas: RunMeta[];
  /** Suggestions from the newest runs (worked out after the page shows). */
  suggestions: Suggestion[] | null;
  /** Steps whose calls were retried or failed, over all saved arrange runs (worked out after the page shows). */
  flaky: FlakyStep[] | null;
}

/** When the simulated history was made, or SEED_OFF when it was turned off (`?noseed`, or removed). */
const SEEDED_KEY = "resourcegraph.arrange.seeded";
const SEED_OFF = "off";
const ENV_KEY = "resourcegraph.arrange.env";

export class ArrangeApp {
  readonly deps: ArrangeDeps;
  readonly store: ArrangeStore;
  readonly state: ArrangeState = { arrangements: [], blocks: [], metas: [], suggestions: null, flaky: null };
  page: PageName = "runs";
  /** The run open on the Runs page: a saved run's id, "live" for a stream, or null for the list. */
  open: string | null = null;
  /** The stream a link or the worker's list gave the live view; it stays in the address, so a reload keeps it. */
  #stream: string | undefined;
  #authoring: PageName = "arrangements";
  readonly #tabs = byId<SjTabs>("page-tabs");
  readonly #authTabs = byId<SjTabs>("authoring-tabs");
  readonly #arrangementsPage: ArrangementsPage;
  readonly #blueprintPage: BlueprintPage;
  readonly #runPage: RunPage;
  readonly #home: RunsHome;
  readonly #insightsPage: InsightsPage;
  readonly #events = new Map<string, readonly GraphEvent[]>();
  readonly #loading = new Set<string>();
  #env: EnvState;

  constructor(deps: ArrangeDeps) {
    this.deps = deps;
    this.store = IndexedDbArrangeStore.available() ? new IndexedDbArrangeStore() : new MemoryArrangeStore();
    this.#tabs.label = "Page";
    this.#tabs.idPrefix = "page";
    this.#tabs.items = [
      { value: "runs", label: "Runs" },
      { value: "authoring", label: "Later: authoring" },
    ];
    this.#tabs.addEventListener("tab-change", (event) => {
      if (event.detail.value === "runs") {
        this.open = null;
        this.show("runs");
      } else this.show(this.#authoring);
    });
    this.#authTabs.label = "Authoring";
    this.#authTabs.idPrefix = "authoring";
    this.#authTabs.items = PAGES.filter((p) => AUTHORING.includes(p.value)).map(({ value, label }) => ({ value, label }));
    this.#authTabs.addEventListener("tab-change", (event) => this.show(event.detail.value as PageName));
    window.addEventListener("hashchange", () => this.#fromHash());
    this.#arrangementsPage = new ArrangementsPage(byId("page-arrangements"), this);
    this.#blueprintPage = new BlueprintPage(byId("page-blueprint"), this);
    this.#runPage = new RunPage(byId("run-head"), byId("handed-view"), this);
    this.#home = new RunsHome(byId("runs-home"), this);
    this.#insightsPage = new InsightsPage(byId("page-insights"), this);
    this.#env = readEnv();
  }

  show(page: PageName, updateHash = true): void {
    this.page = page;
    if (AUTHORING.includes(page)) this.#authoring = page;
    this.#tabs.value = page === "runs" ? "runs" : "authoring";
    this.#authTabs.value = this.#authoring;
    byId("authoring-nav").hidden = page === "runs";
    for (const p of PAGES) byId(`page-${p.value}`).hidden = p.value !== page;
    const runOpen = page === "runs" && this.open !== null;
    byId("runs-home").hidden = runOpen;
    byId("run-view").hidden = !runOpen;
    document.body.dataset.page = page;
    document.body.classList.toggle("run-open", runOpen);
    if (updateHash) {
      const hash = page === "runs" ? runsHash(this.open, this.#stream) : `#${page}`;
      if (location.hash !== hash) history.replaceState(null, "", hash);
    }
    this.render();
  }

  render(): void {
    if (this.page === "arrangements") this.#arrangementsPage.render();
    else if (this.page === "blueprint") this.#blueprintPage.render();
    else if (this.page === "runs") {
      if (this.open) this.#runPage.renderHead(true);
      else this.#home.render();
    } else if (this.page === "insights") this.#insightsPage.render();
  }

  /** Keeps the live parts (Running now, the run head) up to date; called from the frame loop. */
  tick(): void {
    if (this.page !== "runs") return;
    if (this.open) this.#runPage.renderHead();
    else this.#home.tick();
  }

  renderHanded(): void {
    this.#runPage.renderHanded();
  }

  renderTrend(root: HTMLElement): void {
    this.#insightsPage.renderTrend(root);
  }

  /** Insights with one suggestion chosen ("See why" on Arrangements). */
  seeWhy(index = 0): void {
    this.#insightsPage.select(index);
    this.show("insights");
    window.scrollTo({ top: 0 });
  }

  openBlueprint(id: string, node?: string): void {
    this.#blueprintPage.open(id, node);
    this.show("blueprint");
    window.scrollTo({ top: 0 });
  }

  /** Loads arrangements, blocks and runs; makes the simulated history on a first visit, unless the address says `?noseed`. */
  async start(): Promise<void> {
    // Read once: showing a page rewrites the address.
    const { page = "runs", run, stream } = pageFromHash() ?? {};
    this.show(page, false);
    const { arrangements, blocks } = await this.store.load();
    this.state.arrangements = arrangements;
    this.state.blocks = blocks;
    await this.reloadRuns();
    const seededBefore = localStorage.getItem(SEEDED_KEY) !== null;
    // `?noseed` once is enough: this browser then never gets the simulated history.
    if (!seededBefore && noSeedAsked(location.search)) localStorage.setItem(SEEDED_KEY, SEED_OFF);
    if (shouldSeed(this.state.metas, seededBefore, location.search)) {
      this.#home.setStatus("Making a simulated history of 10 pipelines…");
      await new Promise((r) => setTimeout(r, 30));
      for (const run of seedHistory(arrangements, blocks)) await this.deps.runStore.put(makeRun(run));
      localStorage.setItem(SEEDED_KEY, new Date().toISOString());
      this.#home.setStatus("");
      await this.reloadRuns();
      await this.deps.runsChanged();
    }
    if (!localStorage.getItem(ENV_KEY)) {
      const last = Math.max(0, ...this.state.metas.map((m) => m.settings?.pipeline ?? 0));
      this.#env = { ...emptyEnv(), pipeline: last + 1 };
      this.#saveEnv();
    }
    if (run) await (run === "live" ? Promise.resolve(this.openLiveView(stream)) : this.openRunView(run, false));
    else this.render();
    void this.refreshSuggestions();
  }

  #fromHash(): void {
    const h = pageFromHash();
    if (!h) return;
    const other = h.run !== this.open || (h.stream !== undefined && h.stream !== this.#stream);
    if (h.page === "runs" && h.run && other) void (h.run === "live" ? this.openLiveView(h.stream) : this.openRunView(h.run, false));
    else if (h.page === "runs" && !h.run) this.closeRun();
    else if (h.page !== this.page) this.show(h.page, false);
  }

  async reloadRuns(): Promise<void> {
    this.state.metas = await this.deps.runStore.list();
  }

  /** A run was saved by the run tools (a log, a stream that ended): the list shows it. */
  async runsSaved(id?: string): Promise<void> {
    await this.reloadRuns();
    if (this.page !== "runs") return;
    if (!this.open) {
      this.#home.render();
      return;
    }
    // A log loaded or a stream saved while a run is open: the head follows what the run tools now show.
    if (id && this.open !== id && this.deps.current()?.runId === id) {
      const run = await this.deps.runStore.get(id);
      if (!run) return;
      this.open = id;
      this.#runPage.show(run);
      this.show("runs");
    }
  }

  /** The newest saved run's events for an arrangement, when loaded; starts loading them otherwise. */
  latestEvents(arrangementId: string): readonly GraphEvent[] | undefined {
    const meta = latestRuns(this.state.metas).get(arrangementId);
    if (!meta) return undefined;
    const events = this.#events.get(meta.id);
    if (events || this.#loading.has(meta.id)) return events;
    this.#loading.add(meta.id);
    void this.deps.runStore.get(meta.id).then((run) => {
      this.#loading.delete(meta.id);
      if (!run) return;
      this.#events.set(meta.id, run.events);
      this.render();
    });
    return undefined;
  }

  /** Replays the newest run of each arrangement with each change; slow-ish, so it runs after the page shows. */
  async refreshSuggestions(): Promise<void> {
    const latest = [...latestRuns(this.state.metas).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const runs = [];
    for (const meta of latest) {
      const run = await this.deps.runStore.get(meta.id);
      const id = arrangementOf(meta);
      if (run && id) runs.push({ arrangement: id, events: run.events });
    }
    await new Promise((r) => setTimeout(r, 0));
    try {
      this.state.suggestions = suggestions(this.state.arrangements, this.state.blocks, runs);
    } catch {
      this.state.suggestions = [];
    }
    if (this.page !== "runs") this.render();
    await this.#refreshFlaky();
  }

  /** Reads every saved arrange run (events kept once read) for the flaky steps. */
  async #refreshFlaky(): Promise<void> {
    const all: RecordedRun[] = [];
    for (const meta of this.state.metas) {
      const id = arrangementOf(meta);
      if (!id) continue;
      let events = this.#events.get(meta.id);
      if (!events) {
        const run = await this.deps.runStore.get(meta.id);
        if (!run) continue;
        events = run.events;
        this.#events.set(meta.id, events);
      }
      all.push({ arrangement: id, events });
    }
    try {
      this.state.flaky = flakySteps(this.state.arrangements, this.state.blocks, all);
    } catch {
      this.state.flaky = [];
    }
    if (this.page === "insights") this.render();
  }

  /** Arranging per pipeline now: the newest pipeline's total. */
  pipelineTotalMs(): number | undefined {
    const series = pipelineSeries(this.state.arrangements, this.state.metas);
    return series.length ? series[series.length - 1].totalMs : undefined;
  }

  // ------------------------------------------------------------ the simulated test environment

  environmentLine(suite: string): string {
    const shared = (this.#env.items.pipeline ?? []).length;
    const suiteItems = (this.#env.items[`suite:${suite}`] ?? []).length;
    return `Simulated test environment, pipeline ${this.#env.pipeline}: ${suiteItems} item${suiteItems === 1 ? "" : "s"} kept for this suite and ${shared} for the whole pipeline, from earlier arrange runs.`;
  }

  newPipeline(): void {
    this.#env = { ...emptyEnv(), pipeline: this.#env.pipeline + 1 };
    this.#saveEnv();
  }

  #saveEnv(): void {
    localStorage.setItem(ENV_KEY, JSON.stringify(this.#env));
  }

  /** What a destroy deleted is gone from the simulated environment too, so a later arrange makes it again. */
  #forget(events: readonly GraphEvent[]): void {
    const gone = new Set(events.flatMap((e) => (e.event === "arrange.item" && e.action === "deleted" ? [`${e.kind}|${e.name}`] : [])));
    if (!gone.size) return;
    for (const [scope, list] of Object.entries(this.#env.items)) this.#env.items[scope] = list.filter((entry) => !gone.has(entry));
    this.#saveEnv();
  }

  // ------------------------------------------------------------ receiving requests

  #say(text: string): void {
    if (this.open) this.#runPage.setStatus(text);
    else this.#home.setStatus(text);
  }

  /** "Simulate a request": what a test pipeline would send for one of the example graphs. */
  async simulateRequest(arrangementId: string): Promise<void> {
    const arrangement = this.state.arrangements.find((a) => a.id === arrangementId);
    if (!arrangement) return;
    const base = exampleRequest(arrangement, String(this.#env.pipeline));
    await this.receive({ ...base, requestId: `${base.requestId}-${Date.now().toString(36).slice(-5)}` });
  }

  /** A request came in: arrange or destroy it in the background (simulated) and show it live. */
  async receive(request: ArrangeRequest): Promise<void> {
    if (requestAction(request) === "destroy") return this.#destroy(request);
    const plan = planRequest(request, this.state);
    if ("errors" in plan) return this.#say(`The request "${request.requestId}" cannot be planned: ${plan.errors.join(" ")}`);
    await this.arrangeRequest(request, plan);
  }

  /** Arranges against the simulated API in the current pipeline, saves the run and plays it. */
  async arrangeNow(arrangement: Arrangement): Promise<string | undefined> {
    const env = new SimEnvironment(this.#env, arrangement.suite);
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const result = simulateArrangement(arrangement, this.state.blocks, { env, seed, tests: true, failureRate: 0.01, retries: 2 });
    this.#saveEnv();
    const run = makeRun(arrangeRun(arrangement, result.events, this.#env.pipeline));
    await this.#saveAndOpen(run);
    return run.id;
  }

  /** Arranges a received request against the simulated API, with its names (run tag, pipeline). */
  async arrangeRequest(request: ArrangeRequest, plan: RequestPlan): Promise<void> {
    const env = new SimEnvironment(this.#env, request.scope.suite ?? plan.arrangement.suite);
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const name = `${plan.arrangement.name} · request ${request.requestId}`;
    const result = simulateArrangement(plan.arrangement, this.state.blocks, {
      env,
      seed,
      tests: true,
      failureRate: 0.01,
      retries: request.options?.retries ?? 2,
      concurrency: request.options?.concurrency,
      naming: plan.naming,
      name,
    });
    this.#saveEnv();
    // The request's pipeline is the caller's label, not one of the simulated pipelines: leave it out of the series.
    const base = arrangeRun(plan.arrangement, result.events, this.#env.pipeline);
    const settings = { ...base.settings };
    delete settings.pipeline;
    await this.#saveAndOpen(makeRun({ ...base, settings, name }));
  }

  /** A destroy request: deletes what it names (simulated), deepest first, and plays it. */
  async #destroy(request: ArrangeRequest): Promise<void> {
    const target = request.target;
    let previous: StoredRun | undefined;
    if (target && "runId" in target) {
      previous = await this.deps.runStore.get(target.runId);
      if (!previous) return this.#say(`There is no saved run "${target.runId}" to destroy.`);
    }
    const result = previous ? this.resultOf(previous) : undefined;
    const plan = planDestroy(request, this.state, () => (result ? { result } : undefined));
    if ("errors" in plan) return this.#say(plan.errors.join(" "));
    const name = `Destroy ${plan.arrangement?.name ?? `${plan.resources.length} resources`} · request ${request.requestId}`;
    const sim = simulateDestroy(plan, {
      seed: Math.floor(Math.random() * 1_000_000) + 1,
      from: previous?.events,
      failureRate: 0.1,
      retries: request.options?.retries ?? 1,
      concurrency: request.options?.concurrency,
      request: request.requestId,
      name,
    });
    this.#forget(sim.events);
    const run = makeRun({ name, source: "simulated", events: sim.events, scenario: `${DESTROY_PREFIX}${plan.arrangement?.id ?? ""}`, settings: { concurrency: request.options?.concurrency ?? plan.arrangement?.concurrency ?? 8 } });
    await this.#saveAndOpen(run);
  }

  /** "Destroy this run": a destroy request for everything an arrange run made. */
  async destroyRun(runId: string): Promise<void> {
    const run = await this.deps.runStore.get(runId);
    if (!run) return;
    await this.receive(destroyRequest(runId, { requestId: requestIdOf(run), scope: { pipeline: String(run.settings?.pipeline ?? this.#env.pipeline) }, environment: "test-03" }));
  }

  /** The destroy run that tore an arrange run down, if there is one. */
  destroyedBy(run: RunMeta): RunMeta | undefined {
    const name = `request ${requestIdOf(run)}-destroy`;
    return this.state.metas.find((m) => actionOf(m) === "destroy" && m.name.endsWith(name) && m.createdAt >= run.createdAt);
  }

  /** The ArrangeResult of a saved run, from its events. */
  resultOf(run: StoredRun): ArrangeResult {
    const id = arrangementOf(run) ?? (run.scenario?.startsWith(DESTROY_PREFIX) ? run.scenario.slice(DESTROY_PREFIX.length) : undefined);
    const arrangement = this.state.arrangements.find((a) => a.id === id);
    const resolved = arrangement ? resolve(arrangement, this.state.blocks) : undefined;
    const end = run.events.length ? run.events[run.events.length - 1].ts : 0;
    return resultFromEvents(
      {
        requestId: requestIdOf(run),
        runId: run.id,
        arrangement: arrangement ?? { id: id ?? "", name: run.name, revision: 0 },
        startedAt: run.createdAt,
        endedAt: new Date(Date.parse(run.createdAt) + Math.max(0, end - (run.events[0]?.ts ?? end))).toISOString(),
        action: actionOf(run) === "destroy" ? "destroy" : "arrange",
      },
      resolved && !resolved.errors.length ? resolved : undefined,
      run.events,
    );
  }

  downloadResult(run: StoredRun): void {
    const result = this.resultOf(run);
    const blob = new Blob([JSON.stringify(result, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${nameTag(result.requestId) || "run"}.result.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  /** "Open a file": a request (received now), a result, a saved run or an event log. */
  async openFile(file: File): Promise<void> {
    const text = await file.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (isTyped(json)) return this.#openTyped(json, file.name);
    const format = (json as { format?: unknown } | null | undefined)?.format;
    if (format === "resourcegraph.arrange-request") {
      const parsed = parseArrangeRequest(json);
      if (!parsed.ok) return this.#say(`"${file.name}" is not a valid request: ${parsed.errors.join(" ")}`);
      return this.receive(parsed.request);
    }
    if (format === "resourcegraph.arrange-result") {
      const parsed = parseArrangeResult(json);
      if (!parsed.ok) return this.#say(`"${file.name}": ${parsed.error}`);
      const result = parsed.result;
      const prefix = result.action === "destroy" ? DESTROY_PREFIX : ARRANGE_PREFIX;
      const arrangement = this.state.arrangements.find((a) => a.id === result.arrangement.id);
      const run = makeRun({
        name: `${result.arrangement.name} · result ${result.requestId}`,
        source: "recorded",
        events: eventsFromResult(result),
        scenario: `${prefix}${result.arrangement.id}`,
        settings: { revision: result.arrangement.revision, concurrency: arrangement?.concurrency ?? 8 },
      });
      return this.#saveAndOpen(run, Boolean(result.events?.length));
    }
    const read = parseRunFile(text, file.name);
    if (!read.ok) return this.#say(`"${file.name}": ${read.error}.`);
    const run = read.run;
    if (!run.scenario) {
      const info = run.events.find((e) => e.event === "run.info");
      if (info?.event === "run.info" && (info.action || info.arrangement)) run.scenario = `${info.action === "destroy" ? DESTROY_PREFIX : ARRANGE_PREFIX}${info.arrangement ?? ""}`;
    }
    await this.#saveAndOpen(run);
  }

  /** A typed graph (contract version 3): a request plays against the simulated API, a result shows what the worker did. */
  async #openTyped(json: unknown, fileName: string): Promise<void> {
    if ((json as { format: string }).format === "resourcegraph.arrange-result") {
      const parsed = parseTypedResult(json);
      if (!parsed.ok) return this.#say(`"${fileName}": ${parsed.error}`);
      const { result } = parsed;
      const run = makeRun({ name: `${result.name ?? "Typed graph"} · result ${result.requestId}`, source: "recorded", events: eventsFromTypedResult(result), scenario: result.action === "destroy" ? DESTROY_PREFIX : ARRANGE_PREFIX });
      return this.#saveAndOpen(run, Boolean(result.events?.length));
    }
    const parsed = parseTypedRequest(json);
    if (!parsed.ok) return this.#say(`"${fileName}" is not a valid request: ${parsed.errors.join(" ")}`);
    await this.#receiveTyped(parsed.request);
  }

  async #receiveTyped(request: TypedRequest): Promise<void> {
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const target = request.target;
    if (request.action === "destroy" && target) {
      if ("runId" in target) return this.#destroy({ format: request.format, version: 2, action: "destroy", requestId: request.requestId, target, scope: request.scope, environment: request.environment });
      const name = `${request.name ?? `Destroy ${target.resources.length} resources`} · request ${request.requestId}`;
      const sim = simulateDestroy(typedDestroyPlan(target.resources), { seed, retries: request.options?.retries ?? 1, concurrency: request.options?.concurrency, request: request.requestId, name });
      return this.#saveAndOpen(makeRun({ name, source: "simulated", events: sim.events, scenario: DESTROY_PREFIX }));
    }
    const name = `${request.name ?? "Typed graph"} · request ${request.requestId}`;
    await this.#saveAndOpen(makeRun({ name, source: "simulated", events: simulateTyped(request, { seed, name }), scenario: ARRANGE_PREFIX }));
  }

  async #saveAndOpen(run: StoredRun, play = true): Promise<void> {
    await this.deps.runStore.put(run);
    this.#events.set(run.id, run.events);
    await this.reloadRuns();
    await this.deps.runsChanged();
    await this.openRunView(run.id, play);
    if (actionOf(run) === "arrange") void this.refreshSuggestions();
  }

  // ------------------------------------------------------------ one run

  /** Opens a saved run: the live graph as the main view, playing from the start when `play`. */
  async openRunView(id: string, play: boolean): Promise<void> {
    const run = await this.deps.runStore.get(id);
    if (!run) {
      this.open = null;
      this.show("runs");
      this.#home.setStatus(`There is no saved run "${id}".`);
      return;
    }
    this.#events.set(run.id, run.events);
    const now = this.deps.current();
    const alreadyLoaded = now?.runId === run.id;
    this.open = run.id;
    this.#runPage.show(run);
    this.show("runs");
    window.scrollTo({ top: 0 });
    if (!alreadyLoaded) await this.deps.openRun(id, play);
    this.deps.showView("large");
  }

  /**
   * The run view on the current graph, with the Live tab ready to connect. It only connects by itself when the person
   * chose that stream on the page; a link can come from anyone.
   */
  openLiveView(stream?: string, connect = false): void {
    this.open = "live";
    if (stream) this.#stream = stream;
    this.#runPage.show(null);
    this.show("runs");
    this.deps.showLive(stream, connect);
    this.deps.showView("large");
  }

  /** Back to the list; whatever plays keeps playing (it shows under "Running now"). */
  closeRun(): void {
    this.open = null;
    this.show("runs");
  }

  /** "Delete this run": removes a saved run from this browser after asking, then shows the list. */
  async deleteRun(id: string): Promise<void> {
    const meta = this.state.metas.find((m) => m.id === id);
    const name = meta?.name ?? id;
    if (!window.confirm(`Delete the run "${name}" from this browser? This cannot be undone (download the result first to keep it).`)) return;
    await this.#removeRuns([id]);
    if (this.open === id) this.closeRun();
    this.#home.setStatus(`Deleted "${name}".`);
  }

  /** How many saved runs are simulated pipeline runs (the simulated history and Arrange now). */
  simulatedHistoryCount(): number {
    return this.#simulatedHistoryIds().length;
  }

  /** The simulated pipeline runs that may be deleted now: not the one still playing (an Arrange now in progress). */
  #simulatedHistoryIds(): string[] {
    const now = this.deps.current();
    const playing = now?.playing ? now.runId : undefined;
    return this.state.metas.filter((m) => isSimulatedHistory(m) && m.id !== playing).map((m) => m.id);
  }

  /** Removes every simulated pipeline run after asking; the simulated history is not made again in this browser. */
  async removeSimulatedHistory(): Promise<void> {
    const ids = this.#simulatedHistoryIds();
    if (!ids.length) return;
    const runs = ids.length === 1 ? "1 simulated pipeline run" : `${ids.length} simulated pipeline runs`;
    if (!window.confirm(`Delete the ${runs} from this browser? Runs you received or opened stay. This cannot be undone.`)) return;
    await this.#removeRuns(ids);
    localStorage.setItem(SEEDED_KEY, SEED_OFF);
    if (this.open && ids.includes(this.open)) this.closeRun();
    this.#home.setStatus(`Deleted ${runs}.`);
  }

  async #removeRuns(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      await this.deps.runStore.remove(id);
      this.#events.delete(id);
    }
    await this.reloadRuns();
    await this.deps.runsChanged();
    void this.refreshSuggestions();
  }

  // ------------------------------------------------------------ saving (authoring)

  /** The revision the newest run of an arrangement used. */
  #lastRunRevision(id: string): number | undefined {
    return latestRuns(this.state.metas).get(id)?.settings?.revision;
  }

  async saveArrangement(arrangement: Arrangement): Promise<void> {
    arrangement.updatedAt = new Date().toISOString();
    await this.store.putArrangement(arrangement);
    const i = this.state.arrangements.findIndex((a) => a.id === arrangement.id);
    if (i >= 0) this.state.arrangements[i] = arrangement;
    else this.state.arrangements.push(arrangement);
  }

  /** Saves an edited arrangement, noting the change for Insights. */
  async changeArrangement(arrangement: Arrangement, note: string): Promise<void> {
    noteChange(arrangement, this.#lastRunRevision(arrangement.id), note);
    await this.saveArrangement(arrangement);
  }

  async deleteArrangement(id: string): Promise<void> {
    await this.store.removeArrangement(id);
    this.state.arrangements = this.state.arrangements.filter((a) => a.id !== id);
  }

  async saveBlock(block: Block): Promise<void> {
    block.updatedAt = new Date().toISOString();
    await this.store.putBlock(block);
    const i = this.state.blocks.findIndex((b) => b.id === block.id);
    if (i >= 0) this.state.blocks[i] = block;
    else this.state.blocks.push(block);
  }

  /** Saves an edited block; every arrangement that uses it notes the change. */
  async changeBlock(blockId: string, note: string): Promise<void> {
    const block = this.state.blocks.find((b) => b.id === blockId);
    if (!block) return;
    await this.saveBlock(block);
    for (const a of usersOf(blockId, this.state.arrangements)) await this.changeArrangement(a, `${block.name}: ${note}`);
  }
}

/** The request a run ran for: from its name, or (a run of the simulated history) its arrangement and pipeline. */
function requestIdOf(run: RunMeta): string {
  return /· request (\S+)/.exec(run.name)?.[1] ?? `${nameTag(arrangementOf(run) ?? "run")}-${nameTag(String(run.settings?.pipeline ?? ""))}`;
}

function readEnv(): EnvState {
  try {
    const raw = JSON.parse(localStorage.getItem(ENV_KEY) ?? "null") as EnvState | null;
    if (raw && typeof raw.pipeline === "number" && raw.items && typeof raw.items === "object") return raw;
  } catch {
    // A broken value starts a new environment.
  }
  return emptyEnv();
}

/**
 * `#runs`, `#runs/<run id>`, `#runs/live`, `#runs/live/<stream address>` (a worker's link: it fills the address in, the
 * person still presses Connect), or an authoring page (`#blueprint`).
 */
function pageFromHash(): { page: PageName; run?: string; stream?: string } | undefined {
  const name = location.hash.slice(1).split("/", 1)[0];
  if (!PAGES.some((p) => p.value === name)) return undefined;
  return { page: name as PageName, ...(name === "runs" ? parseRunsHash(location.hash.slice("#runs/".length)) : {}) };
}
