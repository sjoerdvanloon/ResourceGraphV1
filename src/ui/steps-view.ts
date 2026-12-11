// The steps view: one card per step (collection + operation) in its collection's column (or its wave), with a
// done/failed bar, one main number, the change against the compare run, and what it waits for and what waits on it.
// The details panel shows the selected step's numbers, what speeding it up would save, the step in every saved run
// and its slowest instances; the instances view lists them all, grouped by status or an attribute.
// Simple mode shows the same data with fewer numbers and plain words. Text from logs only goes in via textContent.
import type { StepImpact, StepModel, StepNode, StepTotals } from "../core/steps.ts";
import type { GraphStore } from "../core/store.ts";
import type { Task, Timeline } from "../core/timing.ts";
import { duration, el, number } from "./dom.ts";

export type Metric = "total" | "p95" | "calls";

export interface CompareRun {
  id: string;
  name: string;
  totals: StepTotals;
}

export interface StepsData {
  model: StepModel;
  impacts: StepImpact | null;
  compare: CompareRun | null;
  metric: Metric;
  simple: boolean;
  selected: string | null;
}

export interface HistoryRow {
  id: string;
  name: string;
  date: string;
  current: boolean;
  compare: boolean;
  calls?: number;
  p95Ms?: number;
  totalMs?: number;
}

export interface StepsHandlers {
  select(key: string): void;
  openInstances(): void;
}

/** Signed difference with a unit: "+1.2 s", "−340 ms", "±0". */
export function signed(value: number, ms: boolean): string {
  if (Math.abs(value) < (ms ? 1 : 0.5)) return "±0";
  const text = ms ? duration(Math.abs(value)) : number(Math.abs(Math.round(value)));
  return `${value > 0 ? "+" : "−"}${text}`;
}

/** "1 call", "24 calls". */
export function calls(n: number): string {
  return `${number(n)} ${n === 1 ? "call" : "calls"}`;
}

function metricValue(node: Pick<StepNode, "totalMs" | "p95Ms" | "calls">, metric: Metric): number {
  return metric === "calls" ? node.calls : metric === "p95" ? node.p95Ms : node.totalMs;
}

function badge(text: string, tone: string): HTMLElement {
  const b = el("sj-badge", { text });
  b.setAttribute("tone", tone);
  return b;
}

/** The step that was selected, or the same step after the grouping changed (its first part, or its base). */
export function resolveSelected(model: StepModel, selected: string | null): StepNode | undefined {
  if (!selected) return undefined;
  return model.byKey.get(selected) ?? model.nodes.find((n) => n.base === selected) ?? model.byKey.get(selected.split("\u0000").slice(0, 2).join("\u0000"));
}

export function renderBoard(box: HTMLElement, data: StepsData, handlers: StepsHandlers): void {
  const { model, simple } = data;
  if (!model.nodes.length) {
    box.replaceChildren(el("p", { class: "hint", text: "No steps yet: start a simulation, load a log or connect to a stream." }));
    return;
  }
  const sel = resolveSelected(model, data.selected);
  const up = new Set(sel?.needs ?? []);
  const down = new Set(sel?.neededBy ?? []);
  const columns = model.columns.map((col, i) => {
    const nodes = col.nodes.map((k) => model.byKey.get(k)).filter((n): n is StepNode => !!n);
    const sub = simple ? `${calls(col.calls)}` : `${col.sub} · ${calls(col.calls)} · ${duration(col.totalMs)}`;
    const section = el(
      "section",
      { class: "step-column", attrs: { "aria-label": col.title } },
      el("h3", { text: col.title }),
      el("div", { class: "hint", text: sub }),
      ...nodes.map((n) => card(n, data, sel, up, down, handlers)),
    );
    return i === 0 ? [section] : [el("div", { class: "step-arrow", text: "→", attrs: { "aria-hidden": "true" } }), section];
  });
  box.replaceChildren(...columns.flat());
}

function card(n: StepNode, data: StepsData, sel: StepNode | undefined, up: Set<string>, down: Set<string>, handlers: StepsHandlers): HTMLElement {
  const { simple, metric, compare } = data;
  const rel = sel?.key === n.key ? "self" : up.has(n.key) ? "up" : down.has(n.key) ? "down" : "";
  const main = simple ? duration(n.busyMs) : metric === "calls" ? `×${number(n.calls)}` : duration(metricValue(n, metric));
  const failedText = n.failed ? ` · ${number(n.failed)} failed` : "";
  const meta = simple
    ? `${calls(n.calls)}${failedText}`
    : metric === "calls"
      ? `${duration(n.totalMs)} total${failedText}`
      : `×${number(n.calls)}${failedText}${n.retried ? ` · ${number(n.retried)} retried` : ""}`;
  const ok = Math.max(0, n.calls - n.failed - n.running);
  const pct = (v: number) => `${n.calls ? (v / n.calls) * 100 : 0}%`;
  const bar = el(
    "span",
    { class: "result-bar", attrs: { role: "img", "aria-label": `${number(ok)} done, ${number(n.failed)} failed${n.running ? `, ${number(n.running)} running` : ""}` } },
    el("span", { class: "seg done", attrs: { style: `width: ${pct(ok)}` } }),
    el("span", { class: "seg failed", attrs: { style: `width: ${pct(n.failed)}` } }),
    el("span", { class: "seg running", attrs: { style: `width: ${pct(n.running)}` } }),
  );
  const foot = el("span", { class: "step-foot" }, el("span", { text: meta }));
  if (compare && !simple) {
    const before = compare.totals.steps.get(n.key);
    if (before) {
      const d = metricValue(n, metric) - metricValue(before, metric);
      const tone = Math.abs(d) < (metric === "calls" ? 0.5 : 50) ? "same" : d < 0 ? "better" : "worse";
      foot.append(el("span", { class: `delta ${tone}`, text: signed(d, metric !== "calls"), title: `Against ${compare.name}` }));
    } else foot.append(el("span", { class: "delta same", text: "new", title: `Not in ${compare.name}` }));
  }
  const button = el(
    "button",
    {
      class: `step-card${n.critical ? " critical" : ""}${rel ? ` rel-${rel}` : ""}`,
      attrs: { type: "button", "aria-pressed": rel === "self" ? "true" : "false" },
    },
    el("span", { class: "step-head" }, el("span", { class: "step-name", text: n.name }), el("span", { class: "step-main", text: main })),
    bar,
    foot,
  );
  const tag =
    rel === "up" ? badge("Needed first", "info") : rel === "down" ? badge("Waits for this", "warning") : n.critical && rel === "" ? badge(simple ? "Longest chain" : "Critical path", "bad") : null;
  if (tag) button.append(tag);
  button.addEventListener("click", () => handlers.select(n.key));
  return button;
}

/** Plain-words impact of making `node` twice as fast. */
export function impactText(node: StepNode, impacts: StepImpact | null, simple: boolean): string {
  if (!impacts) return "Working out what speeding this step up would save…";
  const saved = impacts.savedMs.get(node.key) ?? 0;
  const factor = impacts.faster === 0.5 ? "Twice as fast" : `${Math.round(impacts.faster * 100)}% faster`;
  if (saved < 1)
    return simple
      ? "Making only this step faster would not finish the run sooner: other steps are still busy when it is done."
      : "Making this step faster would not shorten the run: other steps are still busy when it finishes.";
  const share = impacts.baselineMs > 0 ? ` (${Math.round((saved / impacts.baselineMs) * 100)}%)` : "";
  if (simple) return `Making this step twice as fast would finish the whole run ${duration(saved)} sooner${share}.`;
  return `${factor} here would make the whole run ${duration(saved)} shorter${share}${node.critical ? ": it is on the critical path." : "."}`;
}

export function renderDetails(
  box: HTMLElement,
  data: StepsData & { history: HistoryRow[]; store: GraphStore; timeline: Timeline },
  handlers: StepsHandlers,
): void {
  const { model, simple } = data;
  const node = resolveSelected(model, data.selected);
  if (!node) {
    box.replaceChildren(el("h2", { text: "Step details" }), el("p", { class: "hint", text: "Choose a step to see its calls, what it waits for and how it did in other runs." }));
    return;
  }
  const names = (keys: string[]) => keys.map((k) => model.byKey.get(k)?.name ?? k).join(", ");
  const where = `${node.collection} · creates ${node.kinds.join(", ")}${node.value !== undefined && model.groupBy.startsWith("attr:") ? ` · ${model.groupBy.slice(5)} ${node.value}` : ""}`;

  const stats = el("sj-stats", { attrs: { label: "Step numbers" } });
  const stat = (label: string, value: string, note: string) => {
    const s = el("sj-stat");
    s.setAttribute("label", label);
    s.setAttribute("value", value);
    s.setAttribute("note", note);
    stats.append(s);
  };
  if (simple) {
    stat("Calls", number(node.calls), node.failed ? `${number(node.failed)} failed` : "none failed");
    stat("Time", duration(node.busyMs), "while its calls ran");
  } else {
    stat("Calls", `×${number(node.calls)}`, `${number(node.failed)} failed · ${number(node.retried)} retried`);
    stat("Total", duration(node.totalMs), `mean ${duration(node.meanMs)}`);
    stat("p95", duration(node.p95Ms), "per call");
    stat("Waiting", duration(node.waitMs), `mean: ${duration(node.waitDepsMs)} for steps, ${duration(node.waitSlotMs)} for a slot`);
  }

  const parts: (HTMLElement | null)[] = [
    el("div", { class: "hint", text: where }),
    el("h2", { text: node.name }),
    stats,
    el("p", { class: "impact-line", text: impactText(node, data.impacts, simple) }),
  ];
  if (node.needs.length || node.neededBy.length)
    parts.push(
      el(
        "p",
        { class: "hint" },
        node.needs.length ? `Needs first: ${names(node.needs)}. ` : "Needs no other step. ",
        node.neededBy.length ? `Waited on by: ${names(node.neededBy)}.` : "",
      ),
    );

  if (!simple) {
    const rows = data.history;
    const max = Math.max(1, ...rows.map((r) => r.totalMs ?? 0));
    const table = el(
      "table",
      { class: "table history" },
      el("thead", {}, el("tr", {}, ...["Run", "Calls", "p95", "Total"].map((t) => el("th", { text: t })))),
      el(
        "tbody",
        {},
        ...rows.map((r) => {
          const runCell = el("td", { class: "run-cell" }, el("div", { class: "run-name", text: r.name, title: r.name }));
          const when = el("div", { class: "hint", text: r.date });
          if (r.current) when.append(" ", badge("This run", "info"));
          if (r.compare) when.append(" ", badge("Compare", "muted"));
          runCell.append(when);
          // Shaded by time, like the runs matrix: a stronger colour is slower.
          const total =
            r.totalMs === undefined
              ? el("td", { text: "–" })
              : el("td", { class: "total-cell", text: duration(r.totalMs), attrs: { style: `--shade: ${Math.round(8 + (r.totalMs / max) * 52)}%` } });
          return el(
            "tr",
            { class: r.current ? "current" : r.compare ? "compared" : "" },
            runCell,
            el("td", { text: r.calls === undefined ? "–" : number(r.calls) }),
            el("td", { text: r.p95Ms === undefined ? "–" : duration(r.p95Ms) }),
            total,
          );
        }),
      ),
    );
    parts.push(el("h3", { text: "This step in every run" }), rows.length > 1 ? el("div", { class: "matrix-wrap" }, table) : el("p", { class: "hint", text: "Only this run so far: every run you make is saved and shows up here." }));
  }

  const tasks = node.tasks.map((id) => data.timeline.byId.get(id)).filter((t): t is Task => !!t);
  const slowest = [...tasks].sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 6);
  const maxD = Math.max(1, ...slowest.map((t) => t.end - t.start));
  parts.push(
    el("h3", { text: "Slowest instances in this run" }),
    el(
      "div",
      { class: "instance-list" },
      ...slowest.map((t) => {
        const d = t.end - t.start;
        return el(
          "div",
          { class: "instance-row" },
          el("span", { class: "name", text: t.label, title: t.resources.join(", ") }),
          statusBadge(t, simple),
          el("span", { class: "bar-track" }, el("span", { class: `bar-fill ${t.status === "failed" ? "failed" : ""}`, attrs: { style: `width: ${(d / maxD) * 100}%` } })),
          el("span", { class: "dur", text: duration(d) }),
        );
      }),
    ),
  );
  const more = el("button", { class: "linkish", text: tasks.length > 6 ? `and ${number(tasks.length - 6)} more: show all of them in Instances` : "Show them in Instances", attrs: { type: "button" } });
  more.addEventListener("click", () => handlers.openInstances());
  parts.push(more);
  box.replaceChildren(...parts.filter((p): p is HTMLElement => !!p));
}

export function statusBadge(t: Task, simple: boolean): HTMLElement {
  if (t.status === "failed") return badge("Failed", "bad");
  if (t.status === "running") return badge("Running", "info");
  if (t.attempts > 1 && !simple) return badge("Retried", "warning");
  return badge("Done", "good");
}

/** The instances of one step (or every step), grouped by status or by an attribute, slowest first. */
export function renderInstances(
  box: HTMLElement,
  input: { model: StepModel; node: StepNode | undefined; store: GraphStore; timeline: Timeline; group: string; simple: boolean },
  onPick: (resource: string) => void,
): void {
  const { model, node, store, timeline, simple } = input;
  const taskIds = node ? node.tasks : model.nodes.flatMap((n) => n.tasks);
  const tasks = taskIds.map((id) => timeline.byId.get(id)).filter((t): t is Task => !!t);
  const groupOf = (t: Task): string => {
    if (input.group === "status") return t.status === "failed" ? "Failed" : t.status === "running" ? "Running" : t.attempts > 1 && !simple ? "Retried" : "Done";
    if (input.group === "step") return model.byKey.get(model.nodeOf.get(t.id) ?? "")?.name ?? "Other";
    const attr = input.group.slice(5);
    return store.calls.get(t.id)?.attrs?.[attr] ?? `No ${attr}`;
  };
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const g = groupOf(t);
    const list = groups.get(g);
    if (list) list.push(t);
    else groups.set(g, [t]);
  }
  const maxD = Math.max(1, ...tasks.map((t) => t.end - t.start));
  const LIMIT = 200;
  const sections = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([name, list]) => {
      list.sort((a, b) => b.end - b.start - (a.end - a.start));
      const total = list.reduce((s, t) => s + t.end - t.start, 0);
      const rows = list.slice(0, LIMIT).map((t) => {
        const d = t.end - t.start;
        const row = el(
          "button",
          { class: "instance-row", attrs: { type: "button", title: `${t.label}: ${t.resources.join(", ")}` } },
          el("span", { class: "name", text: t.label }),
          statusBadge(t, simple),
          el("span", { class: "bar-track" }, el("span", { class: `bar-fill ${t.status === "failed" ? "failed" : ""}`, attrs: { style: `width: ${(d / maxD) * 100}%` } })),
          el("span", { class: "dur", text: duration(d) }),
          simple ? null : el("span", { class: "dur wait", text: `waited ${duration(Math.max(0, t.start - t.queued))}` }),
        );
        row.addEventListener("click", () => onPick(t.resources[0]));
        return row;
      });
      return el(
        "section",
        { class: "instance-group" },
        el("h3", { text: `${name} · ${calls(list.length)} · ${duration(total)}` }),
        ...rows,
        list.length > LIMIT ? el("p", { class: "hint", text: `and ${number(list.length - LIMIT)} more, shorter ones` }) : null,
      );
    });
  box.replaceChildren(
    el("p", { class: "hint", text: node ? `${node.name} (${node.collection}): ${calls(tasks.length)}, slowest first. Choose one for its details.` : `Every step: ${calls(tasks.length)}, slowest first.` }),
    ...(sections.length ? sections : [el("p", { class: "hint", text: "No calls yet." })]),
  );
}
