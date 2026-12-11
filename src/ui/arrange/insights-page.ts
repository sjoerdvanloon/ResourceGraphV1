// Insights: make arranging faster. Arrange time per pipeline (with a marker where a blueprint changed), the steps that
// fail now and then, and the suggestions, biggest saving first, each worked out by replaying the newest runs with the
// change. A suggestion opens its node in the blueprint.
import { pipelineSeries, type PipelinePoint } from "../../core/arrange/history.ts";
import { seconds, type Suggestion } from "../../core/arrange/insights.ts";
import { el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";
import { badge } from "./arrangements-page.ts";

const INTRO = "Every suggestion is worked out by replaying those runs with the change, not guessed.";
const BARS = 24;

export class InsightsPage {
  readonly #root: HTMLElement;
  readonly #app: ArrangeApp;
  #selected = 0;
  #tableView = false;

  constructor(root: HTMLElement, app: ArrangeApp) {
    this.#root = root;
    this.#app = app;
  }

  /** Selects a suggestion (from "See why" on Arrangements). */
  select(index: number): void {
    this.#selected = index;
  }

  render(): void {
    const { arrangements, metas, suggestions, flaky } = this.#app.state;
    const runs = metas.filter((m) => m.scenario?.startsWith("arrange:")).length;
    const series = pipelineSeries(arrangements, metas).slice(-BARS);
    this.#root.replaceChildren(
      el("div", { class: "ar-title" }, el("h2", { text: "Make arranging faster" }), el("p", { class: "hint", text: `From the last ${runs} arrange runs. ${INTRO}` })),
      el("div", { class: "ins-top" }, this.#chart(series), this.#flaky(flaky)),
      this.#suggestions(suggestions),
    );
  }

  /** The Trend tab of a run: arrange time per pipeline and the steps that fail now and then (no suggestions). */
  renderTrend(root: HTMLElement): void {
    const { arrangements, metas, flaky } = this.#app.state;
    const series = pipelineSeries(arrangements, metas).slice(-BARS);
    root.replaceChildren(el("div", { class: "ins-top" }, this.#chart(series, () => this.renderTrend(root)), this.#flaky(flaky)));
  }

  #chart(series: PipelinePoint[], rerender: () => void = () => this.render()): HTMLElement {
    const box = el("section", { class: "panel ins-chart", attrs: { "aria-label": "Arrange time per pipeline" } });
    const first = series[0];
    const last = series[series.length - 1];
    const toggle = el("button", { class: "linklike", text: this.#tableView ? "Show the chart" : "Show as a table", attrs: { type: "button" } });
    toggle.addEventListener("click", () => {
      this.#tableView = !this.#tableView;
      rerender();
    });
    box.append(
      el(
        "div",
        { class: "ins-chart-head" },
        el("h3", { text: "Arrange time per pipeline, all suites" }),
        last ? el("span", { class: "hint", text: series.length > 1 ? `now ${seconds(last.totalMs)} · was ${seconds(first.totalMs)}` : `now ${seconds(last.totalMs)}` }) : null,
      ),
    );
    if (!series.length) {
      box.append(el("p", { class: "hint", text: "No arrange runs yet." }));
      return box;
    }
    if (this.#tableView) {
      const table = el("table", { class: "table" }, el("thead", {}, el("tr", {}, ...["Pipeline", "Arrange time", "Blueprint change"].map((h) => el("th", { text: h, attrs: { scope: "col" } })))));
      const body = el("tbody");
      for (const p of series) body.append(el("tr", {}, el("td", { text: String(p.pipeline) }), el("td", { text: seconds(p.totalMs) }), el("td", { text: p.markers.join("; ") })));
      table.append(body);
      box.append(el("div", { class: "arr-table-wrap" }, table), toggle);
      return box;
    }
    const max = Math.max(...series.map((p) => p.totalMs), 1);
    const readout = el("p", { class: "hint ins-readout", attrs: { "aria-live": "polite" } });
    const describe = (p: PipelinePoint) => `Pipeline ${p.pipeline}: ${seconds(p.totalMs)}${p.markers.length ? ` · changed: ${p.markers.join("; ")}` : ""}`;
    readout.textContent = describe(last);
    const bars = el("div", { class: "ins-bars", attrs: { role: "list" } });
    const altAt = new Set<number>();
    series.forEach((p, i) => {
      const bar = el("button", {
        class: `ins-bar${i === series.length - 1 ? " now" : ""}`,
        attrs: { type: "button", role: "listitem", "aria-label": describe(p), style: `--h:${((p.totalMs / max) * 100).toFixed(1)}%` },
      });
      bar.append(el("span", { class: "ins-bar-fill" }));
      if (p.markers.length) {
        const note = p.markers.length > 1 ? `${p.markers.length} changes` : p.markers[0];
        // A marker right after another one goes a line higher, so the two never overlap.
        const alt = i > 0 && series[i - 1].markers.length > 0 && !altAt.has(i - 1);
        if (alt) altAt.add(i);
        bar.append(el("span", { class: `ins-mark${alt ? " alt" : ""}`, text: note.length > 22 ? `${note.slice(0, 21)}…` : note }));
      }
      const show = () => (readout.textContent = describe(p));
      bar.addEventListener("mouseenter", show);
      bar.addEventListener("focus", show);
      bar.addEventListener("mouseleave", () => (readout.textContent = describe(last)));
      bars.append(bar);
    });
    box.append(
      bars,
      el("div", { class: "ins-axis hint" }, el("span", { text: `pipeline ${first.pipeline}` }), el("span", { text: `pipeline ${last.pipeline}` })),
      readout,
      toggle,
    );
    return box;
  }

  #flaky(flaky: ArrangeAppFlaky): HTMLElement {
    const box = el("section", { class: "panel ins-flaky", attrs: { "aria-label": "Steps that fail now and then" } }, el("h3", { text: "Steps that fail now and then" }));
    if (flaky === null) box.append(el("p", { class: "hint", text: "Reading the runs…" }));
    else if (!flaky.length) box.append(el("p", { class: "hint", text: "No step was retried or failed in the saved runs." }));
    else
      for (const f of flaky.slice(0, 6)) {
        const name = this.#app.state.arrangements.find((a) => a.id === f.arrangement)?.name ?? f.arrangement;
        const row = el(
          "button",
          { class: "ins-flaky-row", title: "Open this step in the blueprint", attrs: { type: "button" } },
          el("span", {}, el("strong", { text: f.label }), el("span", { class: "hint", text: `${name}: ${f.error}` })),
          badge(`${f.troubled} of ${f.runs}`, f.rate >= 0.2 ? "bad" : "warning"),
        );
        row.addEventListener("click", () => this.#app.openBlueprint(f.arrangement, f.node));
        box.append(row);
      }
    return box;
  }

  #suggestions(list: Suggestion[] | null): HTMLElement {
    const box = el("section", { class: "panel ins-suggestions", attrs: { "aria-label": "Suggestions" } }, el("h3", { text: "Suggestions, biggest saving first" }));
    if (list === null) {
      box.append(el("p", { class: "hint", text: "Replaying the newest runs with each change…" }));
      return box;
    }
    if (!list.length) {
      box.append(el("p", { class: "hint", text: "No change makes arranging noticeably faster: the blueprints already share, batch and start early where they can." }));
      return box;
    }
    if (this.#selected >= list.length) this.#selected = 0;
    const items = el("div", { class: "ins-list" });
    list.forEach((s, i) => {
      const b = el(
        "button",
        { class: "ins-item", attrs: { type: "button", "aria-pressed": String(i === this.#selected) } },
        el("span", { class: "ins-item-main" }, el("strong", { text: s.title.replace(/^./, (c) => c.toUpperCase()) }), el("span", { class: "hint", text: s.where })),
        el("span", { class: "hint ins-effort", text: s.effort }),
        el("span", { class: "ins-save", text: `−${seconds(s.savingMs)}` }),
      );
      b.addEventListener("click", () => {
        this.#selected = i;
        this.render();
        if (matchMedia("(max-width: 760px)").matches) this.#root.querySelector(".ins-detail")?.scrollIntoView({ block: "nearest" });
      });
      items.append(b);
    });
    const sel = list[this.#selected];
    const open = el("button", { class: "primary", text: "Open in blueprint", attrs: { type: "button" } });
    open.addEventListener("click", () => this.#app.openBlueprint(sel.arrangement, sel.node));
    const detail = el(
      "div",
      { class: "ins-detail", attrs: { "aria-live": "polite" } },
      el("p", { class: "hint", text: "What changes" }),
      el("h4", { text: sel.title.replace(/^./, (c) => c.toUpperCase()) }),
      el("p", { text: sel.detail }),
      el("p", { class: "ins-risk" }, badge("Risk", "warning"), ` ${sel.risk}`),
      el("p", { class: "hint", text: `Saves about ${seconds(sel.savingMs)} per pipeline · ${sel.effort.toLowerCase()} change` }),
      open,
    );
    box.append(el("div", { class: "ins-pair" }, items, detail));
    return box;
  }
}

type ArrangeAppFlaky = ArrangeApp["state"]["flaky"];
