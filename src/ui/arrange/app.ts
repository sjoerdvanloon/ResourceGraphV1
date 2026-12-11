// The Arrange pages around the run tools: page navigation, the arrangements and blocks, the saved arrange runs and
// what Insights works out from them. main.ts owns the run tools (the "Details" of an arrange run) and calls startArrange.
import type { SjTabs } from "@sjoerdvanloon/ui";
import { type Arrangement, type Block } from "../../core/arrange/blueprint.ts";
import { arrangementOf, latestRuns, pipelineSeries, seedHistory } from "../../core/arrange/history.ts";
import { suggestions, type Suggestion } from "../../core/arrange/insights.ts";
import { MemoryArrangeStore, type ArrangeStore } from "../../core/arrange/store.ts";
import { makeRun, type RunMeta, type RunStore } from "../../core/runs.ts";
import { IndexedDbArrangeStore } from "../arrange-store-idb.ts";
import { byId } from "../dom.ts";
import { ArrangementsPage } from "./arrangements-page.ts";

export type PageName = "arrangements" | "runs";

export const PAGES: { value: PageName; label: string }[] = [
  { value: "arrangements", label: "Arrangements" },
  { value: "runs", label: "Arrange runs" },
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
}

const SEEDED_KEY = "resourcegraph.arrange.seeded";

export class ArrangeApp {
  readonly deps: ArrangeDeps;
  readonly store: ArrangeStore;
  readonly state: ArrangeState = { arrangements: [], blocks: [], metas: [], suggestions: null };
  page: PageName = "arrangements";
  readonly #tabs = byId<SjTabs>("page-tabs");
  readonly #arrangementsPage: ArrangementsPage;

  constructor(deps: ArrangeDeps) {
    this.deps = deps;
    this.store = IndexedDbArrangeStore.available() ? new IndexedDbArrangeStore() : new MemoryArrangeStore();
    this.#tabs.label = "Page";
    this.#tabs.idPrefix = "page";
    this.#tabs.items = PAGES.map(({ value, label }) => ({ value, label }));
    this.#tabs.addEventListener("tab-change", (event) => this.show(event.detail.value as PageName));
    window.addEventListener("hashchange", () => this.show(pageFromHash() ?? this.page, false));
    this.#arrangementsPage = new ArrangementsPage(byId("page-arrangements"), this);
  }

  show(page: PageName, updateHash = true): void {
    this.page = page;
    this.#tabs.value = page;
    for (const p of PAGES) byId(`page-${p.value}`).hidden = p.value !== page;
    document.body.dataset.page = page;
    if (updateHash && location.hash !== `#${page}`) history.replaceState(null, "", `#${page}`);
    if (page === "arrangements") this.#arrangementsPage.render();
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
    this.#arrangementsPage.render();
    void this.refreshSuggestions();
  }

  async reloadRuns(): Promise<void> {
    this.state.metas = await this.deps.runStore.list();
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
    if (this.page === "arrangements") this.#arrangementsPage.render();
  }

  /** Arranging per pipeline now: the newest pipeline's total. */
  pipelineTotalMs(): number | undefined {
    const series = pipelineSeries(this.state.arrangements, this.state.metas);
    return series.length ? series[series.length - 1].totalMs : undefined;
  }

  async saveArrangement(arrangement: Arrangement): Promise<void> {
    arrangement.updatedAt = new Date().toISOString();
    await this.store.putArrangement(arrangement);
    const i = this.state.arrangements.findIndex((a) => a.id === arrangement.id);
    if (i >= 0) this.state.arrangements[i] = arrangement;
    else this.state.arrangements.push(arrangement);
  }

  async saveBlock(block: Block): Promise<void> {
    block.updatedAt = new Date().toISOString();
    await this.store.putBlock(block);
    const i = this.state.blocks.findIndex((b) => b.id === block.id);
    if (i >= 0) this.state.blocks[i] = block;
    else this.state.blocks.push(block);
  }
}

function pageFromHash(): PageName | undefined {
  const name = location.hash.slice(1);
  return PAGES.some((p) => p.value === name) ? (name as PageName) : undefined;
}
