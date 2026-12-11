// Arrangements: every arrangement per suite with its tests, resources, reuse, last ten times, time and health; the
// blocks library; New arrangement, import and export.
import type { SjToggleGroup } from "@sjoerdvanloon/ui";
import { parseArrangeFile, REUSE_LABELS, toArrangeFile, type Arrangement } from "../../core/arrange/blueprint.ts";
import { arrangementStats, type ArrangementStats } from "../../core/arrange/history.ts";
import { seconds, topSentence } from "../../core/arrange/insights.ts";
import { newId } from "../../core/arrange/store.ts";
import { el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";

const INTRO =
  "Everything your automated tests need to exist before they start: users, groups and teams, case types with permissions, cases with their actors. Arranged once, handed to the tests by name.";

export function badge(text: string, tone: string, title?: string): HTMLElement {
  const b = el("sj-badge", { text, title });
  b.setAttribute("tone", tone);
  return b;
}

/** A small line of the last runs' times, the newest as a dot. */
export function sparkline(values: readonly number[], width = 84, height = 22): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("class", "sparkline");
  svg.setAttribute("aria-hidden", "true");
  if (!values.length) return svg;
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const x = (i: number) => (values.length === 1 ? width - 3 : 3 + (i * (width - 6)) / (values.length - 1));
  const y = (v: number) => height - 3 - ((v - min) / span) * (height - 6);
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" "));
  svg.append(line);
  const dot = document.createElementNS(ns, "circle");
  dot.setAttribute("cx", x(values.length - 1).toFixed(1));
  dot.setAttribute("cy", y(values[values.length - 1]).toFixed(1));
  dot.setAttribute("r", "2.5");
  svg.append(dot);
  return svg;
}

export class ArrangementsPage {
  readonly #app: ArrangeApp;
  #suite = "All";
  #suiteKeys = new Map<string, string>();
  readonly #sentence = el("p", { class: "headline arr-sentence", attrs: { role: "status" } });
  readonly #status = el("p", { class: "hint arr-status", attrs: { role: "status" } });
  readonly #chips = el("sj-toggle-group") as unknown as SjToggleGroup;
  readonly #table = el("div", { class: "arr-table-wrap" });
  readonly #blocks = el("ul", { class: "block-list" });
  readonly #form: HTMLFormElement;

  constructor(root: HTMLElement, app: ArrangeApp) {
    this.#app = app;
    this.#chips.setAttribute("shape", "pill");
    this.#chips.label = "Suite";
    this.#chips.addEventListener("selection-change", (event) => {
      const key = event.detail.value[0] as string | undefined;
      this.#suite = (key && this.#suiteKeys.get(key)) ?? "All";
      this.render();
    });

    const newButton = el("button", { class: "primary", text: "New arrangement", attrs: { type: "button" } });
    const importInput = el("input", { attrs: { type: "file", accept: ".json,application/json", "aria-label": "Import arrangements" } });
    importInput.hidden = true;
    const importButton = el("button", { text: "Import", attrs: { type: "button" } });
    const exportButton = el("button", { text: "Export", attrs: { type: "button" } });
    importButton.addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", () => void this.#import(importInput));
    exportButton.addEventListener("click", () => this.#export());

    this.#form = this.#newForm();
    newButton.addEventListener("click", () => {
      this.#form.hidden = !this.#form.hidden;
      if (!this.#form.hidden) (this.#form.elements.namedItem("name") as HTMLInputElement).focus();
    });

    root.append(
      el(
        "div",
        { class: "arr-head" },
        el("div", { class: "arr-title" }, el("h2", { text: "Arrangements" }), el("p", { class: "hint arr-intro", text: INTRO })),
        el("div", { class: "arr-actions" }, newButton, importButton, exportButton, importInput),
      ),
      this.#sentence,
      this.#status,
      this.#form,
      el(
        "div",
        { class: "arr-body" },
        el("section", { class: "panel arr-main", attrs: { "aria-label": "Arrangements per suite" } }, el("div", { class: "chip-row" }, this.#chips), this.#table),
        el(
          "aside",
          { class: "panel arr-blocks", attrs: { "aria-label": "Blocks" } },
          el("h3", { text: "Blocks" }),
          el("p", { class: "hint", text: "Reusable parts of a blueprint. Change a block once and every arrangement that uses it changes with it." }),
          this.#blocks,
        ),
      ),
    );
  }

  status(text: string): void {
    this.#status.textContent = text;
  }

  #newForm(): HTMLFormElement {
    const form = el("form", { class: "arr-new panel", attrs: { "aria-label": "New arrangement" } });
    form.hidden = true;
    const suites = el("datalist", { attrs: { id: "arr-suites" } });
    form.append(
      el("label", { class: "field" }, el("span", { text: "Name" }), el("input", { attrs: { name: "name", required: "", maxlength: "120", placeholder: "Complaint with a handler" } })),
      el("label", { class: "field" }, el("span", { text: "Suite" }), el("input", { attrs: { name: "suite", required: "", maxlength: "60", list: "arr-suites", placeholder: "Case handling" } })),
      el("label", { class: "field" }, el("span", { text: "Tests that use it" }), el("input", { attrs: { name: "tests", type: "number", min: "0", max: "10000", value: "1" } })),
      suites,
      el("div", { class: "arr-new-actions" }, el("button", { class: "primary", text: "Create", attrs: { type: "submit" } }), el("button", { text: "Cancel", attrs: { type: "button", value: "cancel" } })),
    );
    form.querySelector("button[value=cancel]")!.addEventListener("click", () => {
      form.reset();
      form.hidden = true;
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const data = new FormData(form);
      const name = String(data.get("name") ?? "").trim();
      const suite = String(data.get("suite") ?? "").trim() || "Unsorted";
      if (!name) return;
      const state = this.#app.state;
      const arrangement: Arrangement = {
        id: newId(name, state.arrangements.map((a) => a.id)),
        name,
        suite,
        tests: Math.max(0, Math.floor(Number(data.get("tests")) || 0)),
        revision: 1,
        changes: [{ revision: 1, at: new Date().toISOString(), note: "first version" }],
        nodes: state.blocks.some((b) => b.id === "ten-users") ? [{ id: "users", label: "Ten users", block: "ten-users" }] : [],
        updatedAt: new Date().toISOString(),
      };
      void this.#app.saveArrangement(arrangement).then(() => {
        form.reset();
        form.hidden = true;
        this.#suite = "All";
        this.status(`Created "${name}" in ${suite}.`);
        this.#app.openBlueprint(arrangement.id);
      });
    });
    return form;
  }

  async #import(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    let json: unknown;
    try {
      json = JSON.parse(await file.text());
    } catch {
      this.status(`"${file.name}" is not JSON.`);
      return;
    }
    const parsed = parseArrangeFile(json);
    if (!parsed.ok) {
      this.status(parsed.error);
      return;
    }
    for (const b of parsed.file.blocks) await this.#app.saveBlock(b);
    for (const a of parsed.file.arrangements) await this.#app.saveArrangement(a);
    this.status(`Imported ${parsed.file.arrangements.length} arrangement${parsed.file.arrangements.length === 1 ? "" : "s"} and ${parsed.file.blocks.length} block${parsed.file.blocks.length === 1 ? "" : "s"} from "${file.name}".`);
    this.render();
  }

  #export(): void {
    const { arrangements, blocks } = this.#app.state;
    const blob = new Blob([JSON.stringify(toArrangeFile(arrangements, blocks), null, 2)], { type: "application/json" });
    const a = el("a", { attrs: { href: URL.createObjectURL(blob), download: "resourcegraph-arrangements.json" } });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    this.status(`Exported ${arrangements.length} arrangements and ${blocks.length} blocks as resourcegraph-arrangements.json.`);
  }

  render(): void {
    const { arrangements, blocks, metas, suggestions } = this.#app.state;
    const total = this.#app.pipelineTotalMs();
    this.#sentence.textContent = total === undefined ? "" : topSentence(total, suggestions?.[0]);
    if (total !== undefined && suggestions?.length) {
      const why = el("button", { class: "linklike arr-why", text: "See why", attrs: { type: "button" } });
      why.addEventListener("click", () => this.#app.seeWhy(0));
      this.#sentence.append(" ", why);
    }

    const suites = [...new Set(arrangements.map((a) => a.suite))].sort((a, b) => a.localeCompare(b));
    if (this.#suite !== "All" && !suites.includes(this.#suite)) this.#suite = "All";
    // Toggle values must be plain keys, so each suite gets one.
    this.#suiteKeys = new Map(["All", ...suites].map((s, i) => [i ? `suite${i}` : "all", s]));
    this.#chips.options = [...this.#suiteKeys].map(([value, label]) => ({ value, label }));
    this.#chips.value = [[...this.#suiteKeys].find(([, s]) => s === this.#suite)?.[0] ?? "all"];
    const datalist = this.#form.querySelector("datalist")!;
    datalist.replaceChildren(...suites.map((s) => el("option", { attrs: { value: s } })));

    const stats = arrangements.filter((a) => this.#suite === "All" || a.suite === this.#suite).map((a) => arrangementStats(a, blocks, metas));
    const bySuite = new Map<string, ArrangementStats[]>();
    for (const s of stats) bySuite.set(s.arrangement.suite, [...(bySuite.get(s.arrangement.suite) ?? []), s]);
    const table = el("table", { class: "table arr-table" });
    table.append(
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          ...["Arrangement", "Tests", "Resources", "Reuse", "Last 10", "Time", "Health"].map((h, i) =>
            el("th", { text: h, class: ["", "", "col-resources", "col-reuse", "col-spark", "", ""][i] || undefined, attrs: { scope: "col" } }),
          ),
        ),
      ),
    );
    for (const suite of [...bySuite.keys()].sort((a, b) => a.localeCompare(b))) {
      const body = el("tbody");
      body.append(el("tr", { class: "suite-row" }, el("th", { text: suite, attrs: { colspan: "7", scope: "rowgroup" } })));
      for (const s of bySuite.get(suite)!) body.append(this.#row(s));
      table.append(body);
    }
    if (!stats.length) this.#table.replaceChildren(el("p", { class: "hint", text: "No arrangements yet: choose New arrangement or import a file." }));
    else this.#table.replaceChildren(table);

    this.#blocks.replaceChildren(
      ...blocks.map((b) => {
        const users = arrangements.filter((a) => JSON.stringify(a.nodes).includes(`"block":"${b.id}"`)).length;
        return el(
          "li",
          { class: "block-item" },
          el("span", { class: "block-mark", text: "B", attrs: { "aria-hidden": "true" } }),
          el("div", {}, el("strong", { text: b.name }), el("p", { class: "hint", text: b.description }), el("p", { class: "hint", text: `used by ${users} arrangement${users === 1 ? "" : "s"}` })),
        );
      }),
    );
  }

  #row(s: ArrangementStats): HTMLTableRowElement {
    const a = s.arrangement;
    const latest = s.runs[s.runs.length - 1];
    const name = el("button", { class: "linkish arr-name", text: a.name, title: "Open its blueprint", attrs: { type: "button" } });
    name.addEventListener("click", () => this.#app.openBlueprint(a.id));
    const blueprint = el("button", { class: "small", text: "Blueprint", attrs: { type: "button" } });
    blueprint.addEventListener("click", () => this.#app.openBlueprint(a.id));
    const open = el("button", { class: "small", text: "Latest run", attrs: { type: "button" } });
    open.disabled = !latest;
    open.addEventListener("click", () => latest && void this.#app.openRunView(latest.id, false));
    const errors = s.resolved.errors;
    return el(
      "tr",
      {},
      el("td", {}, name, el("p", { class: "hint", text: errors.length ? `Cannot be arranged: ${errors[0]}` : (a.description ?? "") }), el("div", { class: "arr-row-actions" }, blueprint, open)),
      el("td", { text: String(a.tests) }),
      el("td", { class: "col-resources", text: String(s.resources) }),
      el("td", { class: "col-reuse", text: REUSE_LABELS[s.reuse] }),
      el("td", { class: "col-spark" }, s.last10.length ? sparkline(s.last10) : el("span", { class: "hint", text: "–" })),
      el("td", { text: s.timeMs === undefined ? "–" : seconds(s.timeMs) }),
      el("td", {}, badge(s.health.word, s.health.tone, s.health.detail)),
    );
  }
}
