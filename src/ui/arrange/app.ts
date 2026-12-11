// The Arrange pages around the run tools: page navigation, the arrangements and blocks, the simulated test
// environment, the saved arrange runs and what Insights works out from them. main.ts owns the run tools (the
// "Details" of an arrange run) and creates the ArrangeApp.
import type { SjTabs } from "@sjoerdvanloon/ui";
import { type Arrangement, type Block } from "../../core/arrange/blueprint.ts";
import { noteChange, usersOf } from "../../core/arrange/edit.ts";
import { arrangementOf, arrangeRun, latestRuns, pipelineSeries, seedHistory } from "../../core/arrange/history.ts";
import { flakySteps, suggestions, type FlakyStep, type RecordedRun, type Suggestion } from "../../core/arrange/insights.ts";
import { emptyEnv, SimEnvironment, simulateArrangement, type EnvState } from "../../core/arrange/simulate.ts";
import { MemoryArrangeStore, type ArrangeStore } from "../../core/arrange/store.ts";
import type { GraphEvent } from "../../core/events.ts";
import { makeRun, type RunMeta, type RunStore, type StoredRun } from "../../core/runs.ts";
import type { ArrangeRequest, ArrangeResult, RequestPlan } from "../../core/arrange/contract.ts";
import { IndexedDbArrangeStore } from "../arrange-store-idb.ts";
import { byId } from "../dom.ts";
import { ArrangementsPage } from "./arrangements-page.ts";
import { BlueprintPage } from "./blueprint-page.ts";
import { InsightsPage } from "./insights-page.ts";
import { RunPage, setDetails } from "./run-page.ts";

export type PageName = "arrangements" | "blueprint" | "runs" | "insights";

export const PAGES: { value: PageName; label: string }[] = [
  { value: "arrangements", label: "Arrangements" },
  { value: "blueprint", label: "Blueprint" },
  { value: "runs", label: "Arrange runs" },
  { value: "insights", label: "Insights" },
];

export interface ArrangeDeps {
  runStore: RunStore;
  /** Opens a saved run in the run tools. */
  openRun(id: string): Promise<void>;
  /** The run tools' list of saved runs changed. */
  runsChanged(): Promise<void>;
}

/** What every Arrange page reads. */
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

const SEEDED_KEY = "resourcegraph.arrange.seeded";
const ENV_KEY = "resourcegraph.arrange.env";

export class ArrangeApp {
  readonly deps: ArrangeDeps;
  readonly store: ArrangeStore;
  readonly state: ArrangeState = { arrangements: [], blocks: [], metas: [], suggestions: null, flaky: null };
  page: PageName = "arrangements";
  readonly #tabs = byId<SjTabs>("page-tabs");
  readonly #arrangementsPage: ArrangementsPage;
  readonly #blueprintPage: BlueprintPage;
  readonly #runPage: RunPage;
  readonly #insightsPage: InsightsPage;
  #openingNewest = false;
  readonly #events = new Map<string, readonly GraphEvent[]>();
  readonly #loading = new Set<string>();
  #env: EnvState;

  constructor(deps: ArrangeDeps) {
    this.deps = deps;
    this.store = IndexedDbArrangeStore.available() ? new IndexedDbArrangeStore() : new MemoryArrangeStore();
    this.#tabs.label = "Page";
    this.#tabs.idPrefix = "page";
    this.#tabs.items = PAGES.map(({ value, label }) => ({ value, label }));
    this.#tabs.addEventListener("tab-change", (event) => this.show(event.detail.value as PageName));
    window.addEventListener("hashchange", () => this.show(pageFromHash() ?? this.page, false));
    this.#arrangementsPage = new ArrangementsPage(byId("page-arrangements"), this);
    this.#blueprintPage = new BlueprintPage(byId("page-blueprint"), this);
    this.#runPage = new RunPage(byId("arrange-run"), this);
    this.#insightsPage = new InsightsPage(byId("page-insights"), this);
    this.#env = readEnv();
  }

  show(page: PageName, updateHash = true): void {
    this.page = page;
    this.#tabs.value = page;
    for (const p of PAGES) byId(`page-${p.value}`).hidden = p.value !== page;
    document.body.dataset.page = page;
    if (updateHash && location.hash !== `#${page}`) history.replaceState(null, "", `#${page}`);
    this.render();
  }

  render(): void {
    if (this.page === "arrangements") this.#arrangementsPage.render();
    else if (this.page === "blueprint") this.#blueprintPage.render();
    else if (this.page === "runs") {
      if (!this.#runPage.runId && !this.#openingNewest) this.#openNewest();
      else this.#runPage.render();
    } else if (this.page === "insights") this.#insightsPage.render();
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

  /** Loads arrangements, blocks and runs; makes the simulated history on a first visit. */
  async start(): Promise<void> {
    this.show(pageFromHash() ?? "arrangements", false);
    const { arrangements, blocks } = await this.store.load();
    this.state.arrangements = arrangements;
    this.state.blocks = blocks;
    await this.reloadRuns();
    if (!this.state.metas.some((m) => arrangementOf(m)) && !localStorage.getItem(SEEDED_KEY)) {
      this.#arrangementsPage.status("Making a simulated history of 10 pipelines…");
      await new Promise((r) => setTimeout(r, 30));
      for (const run of seedHistory(arrangements, blocks)) await this.deps.runStore.put(makeRun(run));
      localStorage.setItem(SEEDED_KEY, new Date().toISOString());
      this.#arrangementsPage.status("");
      await this.reloadRuns();
      await this.deps.runsChanged();
    }
    if (!localStorage.getItem(ENV_KEY)) {
      const last = Math.max(0, ...this.state.metas.map((m) => m.settings?.pipeline ?? 0));
      this.#env = { ...emptyEnv(), pipeline: last + 1 };
      this.#saveEnv();
    }
    this.render();
    void this.refreshSuggestions();
  }

  async reloadRuns(): Promise<void> {
    this.state.metas = await this.deps.runStore.list();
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
    this.render();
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

  /** Arranges against the simulated API in the current pipeline, saves the run and opens it. */
  async arrangeNow(arrangement: Arrangement): Promise<string | undefined> {
    const env = new SimEnvironment(this.#env, arrangement.suite);
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const result = simulateArrangement(arrangement, this.state.blocks, { env, seed, tests: true, failureRate: 0.01, retries: 2 });
    this.#saveEnv();
    const run = makeRun(arrangeRun(arrangement, result.events, this.#env.pipeline));
    await this.#saveAndOpen(run);
    return run.id;
  }

  /** Arranges an opened request against the simulated API, with its names (run tag, pipeline). */
  async arrangeRequest(request: ArrangeRequest, plan: RequestPlan): Promise<void> {
    const env = new SimEnvironment(this.#env, request.scope.suite ?? plan.arrangement.suite);
    const seed = Math.floor(Math.random() * 1_000_000) + 1;
    const result = simulateArrangement(plan.arrangement, this.state.blocks, {
      env,
      seed,
      tests: true,
      failureRate: 0.01,
      retries: request.options?.retries ?? 2,
      concurrency: request.options?.concurrency,
      naming: plan.naming,
      name: `${plan.arrangement.name} · request ${request.requestId}`,
    });
    this.#saveEnv();
    // The request's pipeline is the caller's label, not one of the simulated pipelines: leave it out of the series.
    const base = arrangeRun(plan.arrangement, result.events, this.#env.pipeline);
    const settings = { ...base.settings };
    delete settings.pipeline;
    const run = makeRun({ ...base, settings, name: `${plan.arrangement.name} · request ${request.requestId}` });
    await this.#saveAndOpen(run);
  }

  /** Keeps an opened result's events as a saved run, so the run tools can show it too. */
  async saveOpenedResult(result: ArrangeResult): Promise<void> {
    const arrangement = this.state.arrangements.find((a) => a.id === result.arrangement.id);
    const run = makeRun({
      name: `${result.arrangement.name} · result ${result.requestId}`,
      source: "recorded",
      events: result.events ?? [],
      scenario: `arrange:${result.arrangement.id}`,
      settings: { revision: result.arrangement.revision, concurrency: arrangement?.concurrency ?? 8 },
    });
    await this.deps.runStore.put(run);
    this.#events.set(run.id, run.events);
    await this.reloadRuns();
    await this.deps.runsChanged();
    await this.deps.openRun(run.id);
  }

  async #saveAndOpen(run: StoredRun): Promise<void> {
    await this.deps.runStore.put(run);
    this.#events.set(run.id, run.events);
    await this.reloadRuns();
    await this.deps.runsChanged();
    await this.openRunView(run.id);
    void this.refreshSuggestions();
  }

  // ------------------------------------------------------------ the run screen

  detailsOpen = false;

  /** Shows a saved run on the Arrange runs page, and loads it into the run tools (its Details). */
  async openRunView(id: string): Promise<void> {
    const run = await this.deps.runStore.get(id);
    if (!run) return;
    this.#events.set(run.id, run.events);
    this.#runPage.showRun(run);
    this.show("runs");
    window.scrollTo({ top: 0 });
    await this.deps.openRun(id);
  }

  /** The newest arrange run, when the page shows none yet. */
  #openNewest(): void {
    const newest = this.state.metas.find((m) => arrangementOf(m));
    this.#runPage.render();
    if (!newest) return;
    this.#openingNewest = true;
    void this.openRunView(newest.id).finally(() => (this.#openingNewest = false));
  }

  toggleDetails(): void {
    this.detailsOpen = !this.detailsOpen;
    setDetails(this.detailsOpen);
    this.#runPage.render();
    if (this.detailsOpen) byId("run-details").scrollIntoView({ block: "start" });
  }

  // ------------------------------------------------------------ saving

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

function readEnv(): EnvState {
  try {
    const raw = JSON.parse(localStorage.getItem(ENV_KEY) ?? "null") as EnvState | null;
    if (raw && typeof raw.pipeline === "number" && raw.items && typeof raw.items === "object") return raw;
  } catch {
    // A broken value starts a new environment.
  }
  return emptyEnv();
}

function pageFromHash(): PageName | undefined {
  const name = location.hash.slice(1);
  return PAGES.some((p) => p.value === name) ? (name as PageName) : undefined;
}
