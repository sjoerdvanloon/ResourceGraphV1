// The runs tab: every saved run (newest first) with open, rename, export and delete, two columns to pick runs A and B,
// the matrix of steps × runs (total time, calls under it, shaded by time, the change from A to B, and a sentence on
// what to speed up next), and in detail the comparison of A and B: makespan and counts, per-kind changes, and what
// changed on the critical path.
import { compareRuns, toRunFile, type RunMeta, type RunStore, type StoredRun } from "../core/runs.ts";
import { stepTotals, type StepTotals } from "../core/steps.ts";
import { byId, duration, el, number } from "./dom.ts";

export interface RunsHandlers {
  open(run: StoredRun): void;
  status(text: string): void;
  /** The list of saved runs changed (deleted, renamed, refreshed). */
  changed?(runs: RunMeta[]): void;
}

/** The matrix shows at most this many runs, the newest. */
const MATRIX_RUNS = 8;

const SOURCE_LABELS: Record<string, string> = {
  simulated: "Simulated",
  replayed: "Replayed",
  live: "Live",
  recorded: "Recorded",
};

export class RunsPanel {
  #store: RunStore;
  #handlers: RunsHandlers;
  #runs: RunMeta[] = [];
  #a: string | null = null;
  #b: string | null = null;
  #editing: string | null = null;
  #simple = false;
  /** Step totals per run id (a run's events never change; a rename does not touch them). */
  #totals = new Map<string, StepTotals>();

  constructor(store: RunStore, handlers: RunsHandlers) {
    this.#store = store;
    this.#handlers = handlers;
  }

  setSimple(on: boolean): void {
    this.#simple = on;
    if (!byId("runs").hidden) void this.#renderCompare();
  }

  async #totalsOf(id: string): Promise<StepTotals | undefined> {
    const hit = this.#totals.get(id);
    if (hit) return hit;
    const run = await this.#store.get(id);
    if (!run) return undefined;
    const totals = stepTotals(run.events, "collection", true);
    this.#totals.set(id, totals);
    return totals;
  }

  async refresh(): Promise<void> {
    try {
      this.#runs = await this.#store.list();
    } catch (error) {
      this.#handlers.status(`The saved runs could not be read: ${(error as Error).message}`);
      this.#runs = [];
    }
    const ids = new Set(this.#runs.map((r) => r.id));
    if (this.#a && !ids.has(this.#a)) this.#a = null;
    if (this.#b && !ids.has(this.#b)) this.#b = null;
    // Compare the two newest by default.
    if (!this.#a && !this.#b && this.#runs.length >= 2) {
      this.#a = this.#runs[1].id;
      this.#b = this.#runs[0].id;
    }
    for (const id of [...this.#totals.keys()]) if (!ids.has(id)) this.#totals.delete(id);
    this.#handlers.changed?.(this.#runs);
    this.#renderList();
    await this.#renderCompare();
  }

  /** Steps × runs: total time with calls under it, shaded by time; the change from A to B; and what to speed up next. */
  async #renderMatrix(): Promise<HTMLElement[]> {
    // The newest runs with mostly the same steps as B (or the newest run): runs of another script would leave the
    // matrix mostly empty. A and B are always in.
    const recent = this.#runs.slice(0, 24);
    if (!recent.length) return [];
    const all = await Promise.all(recent.map((r) => this.#totalsOf(r.id)));
    const ref = Math.max(0, recent.findIndex((r) => r.id === this.#b));
    const refKeys = new Set(all[ref]?.steps.keys() ?? []);
    const alike = (t: StepTotals | undefined): boolean => {
      if (!t) return false;
      let same = 0;
      for (const k of t.steps.keys()) if (refKeys.has(k)) same++;
      return same * 2 >= Math.max(1, refKeys.size, t.steps.size);
    };
    const picked: number[] = [];
    for (let i = 0; i < recent.length && picked.length < MATRIX_RUNS; i++)
      if (i === ref || recent[i].id === this.#a || alike(all[i])) picked.push(i);
    picked.reverse();
    const runs = picked.map((i) => recent[i]);
    const totals = picked.map((i) => all[i]);
    const leftOut = this.#runs.length - runs.length;
    const simple = this.#simple;
    // Rows: every step of every run, in the newest run's order first.
    const rows = new Map<string, { collection: string; name: string }>();
    for (let i = totals.length - 1; i >= 0; i--)
      for (const s of totals[i]?.steps.values() ?? []) if (!rows.has(s.key)) rows.set(s.key, { collection: s.collection, name: s.name });
    // Simple mode shows how long a step was busy (wall-clock), otherwise its total call time.
    const timeOf = (s: { totalMs: number; busyMs: number }) => (simple ? s.busyMs : s.totalMs);
    const max = Math.max(1, ...totals.flatMap((t) => [...(t?.steps.values() ?? [])].map(timeOf)));
    const ai = runs.findIndex((r) => r.id === this.#a);
    const bi = runs.findIndex((r) => r.id === this.#b);
    const pair = ai >= 0 && bi >= 0 && ai !== bi;
    const label = (i: number) => (i === ai ? "A" : i === bi ? "B" : "");
    const head = el(
      "tr",
      {},
      el("th", { text: "Collection" }),
      el("th", { text: "Step" }),
      ...runs.map((r, i) =>
        el(
          "th",
          { class: "run-head", title: r.name },
          el("div", { class: "run-name", text: `${label(i) ? `${label(i)}: ` : ""}${r.name}` }),
          el("div", { class: "hint", text: new Date(r.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) }),
        ),
      ),
      pair && !simple ? el("th", { text: "A → B" }) : null,
    );
    const deltaCell = (x: number | undefined, y: number | undefined) => {
      if (x === undefined || y === undefined) return el("td", { class: "delta same", text: "–" });
      const d = y - x;
      const tone = Math.abs(d) < 50 ? "same" : d < 0 ? "better" : "worse";
      return el("td", { class: `delta ${tone}`, text: Math.abs(d) < 1 ? "±0" : `${d > 0 ? "+" : "−"}${duration(Math.abs(d))}` });
    };
    const body = [...rows.entries()].map(([key, row]) => {
      const cells = totals.map((t) => {
        const s = t?.steps.get(key);
        if (!s) return el("td", { class: "cell empty", text: "–" });
        const share = timeOf(s) / max;
        return el(
          "td",
          { class: `cell${share > 0.5 ? " strong" : ""}`, attrs: { style: `--shade: ${Math.round(8 + share * 62)}%` } },
          el("div", { class: "cell-time", text: duration(timeOf(s)) }),
          simple ? null : el("div", { class: "cell-calls", text: `×${number(s.calls)}${s.failed ? ` · ${number(s.failed)} failed` : ""}` }),
        );
      });
      const a = pair ? totals[ai]?.steps.get(key) : undefined;
      const b = pair ? totals[bi]?.steps.get(key) : undefined;
      return el("tr", {}, el("td", { class: "hint", text: row.collection }), el("td", { class: "step-cell", text: row.name }), ...cells, pair && !simple ? deltaCell(a?.totalMs, b?.totalMs) : null);
    });
    const whole = el(
      "tr",
      { class: "whole" },
      el("td"),
      el("td", { text: "Whole run" }),
      ...totals.map((t) => el("td", { text: t ? duration(t.makespan) : "–" })),
      pair && !simple ? deltaCell(totals[ai]?.makespan, totals[bi]?.makespan) : null,
    );
    const table = el("table", { class: "table matrix" }, el("thead", {}, head), el("tbody", {}, ...body, whole));
    const others = leftOut > 0 ? ` ${number(leftOut)} saved ${leftOut === 1 ? "run" : "runs"} of other scripts or older are left out.` : "";
    const intro = simple
      ? `Every step across your saved runs: how long it was busy. A stronger colour is slower.${others}`
      : `Every step across your saved runs: total call time, with calls under it. A stronger colour is slower.${pair ? " The last column is the change from A to B." : " Pick a run as A and another as B for the change between them."}${others}`;
    return [
      el("h3", { text: "Compare runs" }),
      el("p", { class: "headline", text: this.#reading(runs, totals, pair ? ai : -1, pair ? bi : -1) }),
      el("p", { class: "hint", text: intro }),
      el("div", { class: "matrix-wrap" }, table),
    ];
  }

  /** One generated sentence: what changed most from A to B, and which step of B (or the newest run) to speed up next. */
  #reading(runs: RunMeta[], totals: (StepTotals | undefined)[], ai: number, bi: number): string {
    const target = bi >= 0 ? bi : totals.length - 1;
    const t = totals[target];
    const parts: string[] = [];
    if (ai >= 0 && bi >= 0) {
      const a = totals[ai];
      const b = totals[bi];
      if (a && b) {
        const d = b.makespan - a.makespan;
        let most: { name: string; d: number } | null = null;
        for (const [key, s] of b.steps) {
          const before = a.steps.get(key);
          if (!before) continue;
          const change = s.totalMs - before.totalMs;
          if (!most || Math.abs(change) > Math.abs(most.d)) most = { name: s.name, d: change };
        }
        const whole = Math.abs(d) < 50 ? "took about as long" : `got ${duration(Math.abs(d))} ${d < 0 ? "shorter" : "longer"}`;
        parts.push(
          this.#simple
            ? `From A to B the whole run ${whole}.${most && Math.abs(most.d) >= 50 ? ` The biggest change was in ${most.name.toLowerCase()}.` : ""}`
            : `From A to B the whole run ${whole}.${most && Math.abs(most.d) >= 50 ? ` ${most.name} changed most: ${most.d < 0 ? "−" : "+"}${duration(Math.abs(most.d))} of call time.` : ""}`,
        );
      }
    }
    const w = t?.worthiest;
    if (w) {
      const which = bi >= 0 ? "In B" : `In ${runs[target].name}`;
      parts.push(
        w.savedMs >= 1
          ? this.#simple
            ? `${which}, ${w.name.toLowerCase()} is worth improving next: twice as fast would finish the run ${duration(w.savedMs)} sooner.`
            : `${which}, ${w.name} is the step worth speeding up next: ${duration(w.totalMs)} total, and ${duration(w.savedMs)} off the whole run if it were twice as fast.`
          : `${which}, no single step would shorten the run by being faster on its own.`,
      );
    }
    return parts.join(" ");
  }

  #renderList(): void {
    const table = byId("runs-table");
    if (!this.#runs.length) {
      table.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { text: "No runs saved yet. Every run you simulate, replay, stream or import is kept here, in this browser." }))));
      return;
    }
    const head = el(
      "thead",
      {},
      el("tr", {}, ...["Run", "Source", "Saved", "Resources", "Makespan", "A", "B", ""].map((text) => el("th", { text }))),
    );
    const body = el("tbody");
    for (const run of this.#runs) {
      const nameCell = el("td");
      if (this.#editing === run.id) {
        const input = el("input", { class: "rename", attrs: { type: "text", maxlength: "120", "aria-label": "New name" } });
        input.value = run.name;
        const finish = async (save: boolean) => {
          if (this.#editing !== run.id) return;
          this.#editing = null;
          if (save && input.value.trim() && input.value !== run.name) await this.#store.rename(run.id, input.value);
          await this.refresh();
        };
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") void finish(true);
          if (event.key === "Escape") void finish(false);
        });
        input.addEventListener("blur", () => void finish(true));
        nameCell.append(input);
        queueMicrotask(() => {
          input.focus();
          input.select();
        });
      } else nameCell.append(el("span", { text: run.name }), el("div", { class: "hint", text: kindsLine(run) }));
      const pick = (side: "a" | "b") => {
        const radio = el("input", { attrs: { type: "radio", name: `compare-${side}`, "aria-label": `Compare as ${side.toUpperCase()}` } });
        radio.checked = (side === "a" ? this.#a : this.#b) === run.id;
        radio.addEventListener("change", () => {
          if (side === "a") this.#a = run.id;
          else this.#b = run.id;
          void this.#renderCompare();
        });
        return el("td", {}, radio);
      };
      const actions = el(
        "td",
        { class: "row-actions" },
        button("Open", () => void this.#open(run.id)),
        button("Rename", () => {
          this.#editing = run.id;
          this.#renderList();
        }),
        button("Export", () => void this.#export(run.id)),
        button("Delete", () => void this.#remove(run)),
      );
      body.append(
        el(
          "tr",
          {},
          nameCell,
          el("td", { text: SOURCE_LABELS[run.source] ?? run.source }),
          el("td", { text: new Date(run.createdAt).toLocaleString() }),
          el("td", { text: number(run.summary.resources) }),
          el("td", { text: duration(run.summary.makespanMs) }),
          pick("a"),
          pick("b"),
          actions,
        ),
      );
    }
    table.replaceChildren(head, body);
  }

  async #open(id: string): Promise<void> {
    const run = await this.#store.get(id);
    if (run) this.#handlers.open(run);
  }

  async #export(id: string): Promise<void> {
    const run = await this.#store.get(id);
    if (!run) return;
    const blob = new Blob([toRunFile(run)], { type: "application/json" });
    const safe = run.name.replace(/[^a-z0-9-_ ]+/gi, "").trim().replace(/\s+/g, "-").slice(0, 60) || "run";
    const a = el("a", { attrs: { href: URL.createObjectURL(blob), download: `${safe}.run.json` } });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async #remove(run: RunMeta): Promise<void> {
    if (!window.confirm(`Delete the run "${run.name}" from this browser? This cannot be undone (export it first to keep a copy).`)) return;
    await this.#store.remove(run.id);
    this.#handlers.status(`Deleted "${run.name}".`);
    await this.refresh();
  }

  async #renderCompare(): Promise<void> {
    const box = byId("compare");
    byId("matrix").replaceChildren(...(await this.#renderMatrix()));
    if (!this.#a || !this.#b) {
      box.replaceChildren(el("p", { class: "hint", text: "Pick a run as A and another as B to compare them." }));
      return;
    }
    if (this.#a === this.#b) {
      box.replaceChildren(el("p", { class: "hint", text: "A and B are the same run: pick another for one of them." }));
      return;
    }
    const [a, b] = await Promise.all([this.#store.get(this.#a), this.#store.get(this.#b)]);
    if (!a || !b) return;
    const c = compareRuns(a, b);
    const delta = (x: number, y: number, ms: boolean) => {
      const d = y - x;
      if (d === 0) return "same";
      const text = ms ? duration(Math.abs(d)) : number(Math.abs(d));
      const pct = x ? ` (${d > 0 ? "+" : "−"}${Math.abs((d / x) * 100).toFixed(0)}%)` : "";
      return `${d > 0 ? "+" : "−"}${text}${pct}`;
    };
    const totals = el(
      "table",
      { class: "table" },
      el("thead", {}, el("tr", {}, el("th", { text: "" }), el("th", { text: `A: ${a.name}` }), el("th", { text: `B: ${b.name}` }), el("th", { text: "B − A" }))),
      el(
        "tbody",
        {},
        ...(
          [
            ["Makespan", c.makespan, true],
            ["Calls", c.calls, false],
            ["Resources", c.resources, false],
            ["Failed calls", c.failed, false],
            ["Retries", c.retries, false],
            ["Concurrency", c.concurrency, false],
          ] as [string, [number, number], boolean][]
        ).map(([label, [x, y], ms]) =>
          el("tr", {}, el("td", { text: label }), el("td", { text: ms ? duration(x) : number(x) }), el("td", { text: ms ? duration(y) : number(y) }), el("td", { text: delta(x, y, ms) })),
        ),
      ),
    );
    const kinds = el(
      "table",
      { class: "table" },
      el(
        "thead",
        {},
        el("tr", {}, ...["Kind", "Calls A / B", "Mean A", "Mean B", "Mean B − A", "p95 A", "p95 B", "Critical A", "Critical B"].map((text) => el("th", { text }))),
      ),
      el(
        "tbody",
        {},
        ...c.kinds.map((k) =>
          el(
            "tr",
            {},
            el("td", { text: k.kind }),
            el("td", { text: `${number(k.a?.calls ?? 0)} / ${number(k.b?.calls ?? 0)}` }),
            el("td", { text: k.a ? duration(k.a.meanMs) : "–" }),
            el("td", { text: k.b ? duration(k.b.meanMs) : "–" }),
            el("td", { text: k.a && k.b ? delta(k.a.meanMs, k.b.meanMs, true) : "–" }),
            el("td", { text: k.a ? duration(k.a.p95Ms) : "–" }),
            el("td", { text: k.b ? duration(k.b.p95Ms) : "–" }),
            el("td", { text: k.a?.criticalCalls ? duration(k.a.criticalMs) : "–" }),
            el("td", { text: k.b?.criticalCalls ? duration(k.b.criticalMs) : "–" }),
          ),
        ),
      ),
    );
    const pathLine = (label: string, p: (typeof c.path)[0]) =>
      el("li", { text: `${label}: ${p.kinds.map(([kind, n]) => (n > 1 ? `${kind} ×${n}` : kind)).join(" → ") || "–"} (${p.calls} calls)` });
    const list = (ids: string[]) => (ids.length ? `${ids.slice(0, 12).join(", ")}${ids.length > 12 ? `, and ${ids.length - 12} more` : ""}` : "none");
    box.replaceChildren(
      el(
        "div",
        { class: "dev-only" },
        el("h3", { text: "A and B in detail" }),
        totals,
        el("h3", { text: "Per kind" }),
        kinds,
        el("h3", { text: "Critical path" }),
        el(
          "ul",
          { class: "path-list" },
          pathLine("A", c.path[0]),
          pathLine("B", c.path[1]),
          el("li", { text: `Only on A's path: ${list(c.onlyOnA)}` }),
          el("li", { text: `Only on B's path: ${list(c.onlyOnB)}` }),
        ),
      ),
    );
  }
}

function kindsLine(run: RunMeta): string {
  const entries = Object.entries(run.summary.kinds);
  const shown = entries.slice(0, 6).map(([kind, n]) => `${number(n)} ${kind}`);
  return `${shown.join(" · ")}${entries.length > 6 ? " · …" : ""}${run.summary.failed ? ` · ${number(run.summary.failed)} failed` : ""}`;
}

function button(text: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", { text, attrs: { type: "button" } });
  b.addEventListener("click", onClick);
  return b;
}
