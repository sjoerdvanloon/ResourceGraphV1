// The timing tab: the run's makespan and concurrency, the impact ranking (where making calls faster saves the most
// time) and the per-kind table. All numbers come from `src/core/timing.ts`; this file only renders them.
import type { SjStat } from "@sjoerdvanloon/ui";
import type { Impact, KindStats, PathStep, Timeline } from "../core/timing.ts";
import { byId, duration, el, number } from "./dom.ts";

export interface TimingData {
  timeline: Timeline;
  path: PathStep[];
  kinds: KindStats[];
  impact: Impact;
}

export interface TimingHandlers {
  /** Highlights these resources on the graphs. */
  highlight(resourceIds: string[]): void;
  select(resourceId: string): void;
}

function stat(id: string, value: string, note: string): void {
  const s = byId<SjStat>(id);
  s.setAttribute("value", value);
  s.setAttribute("note", note);
}

export function renderTiming(data: TimingData | null, handlers: TimingHandlers): void {
  const impactTable = byId("impact-table");
  const kindTable = byId("kind-table");
  if (!data || !data.timeline.tasks.length) {
    stat("timing-makespan", "–", "first ask to last finish");
    stat("timing-concurrency", "–", "");
    stat("timing-path", "–", "");
    stat("timing-calls", "–", "");
    impactTable.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { text: "No calls yet: start a run, load a log or import a recording." }))));
    kindTable.replaceChildren();
    byId("impact-method").textContent = "";
    return;
  }
  const { timeline: tl, path, kinds, impact } = data;
  stat("timing-makespan", duration(tl.makespan), `model: ${duration(impact.baselineMs)}`);
  stat("timing-concurrency", String(tl.concurrency), tl.concurrencyInferred ? "peak in flight (the run did not say)" : "calls at once, from the run");
  const pathMs = path.reduce((s, step) => {
    const t = tl.byId.get(step.task);
    return s + (t ? t.end - t.start : 0);
  }, 0);
  stat("timing-path", `${path.length} calls`, `${duration(pathMs)} running, the rest waiting`);
  const failed = tl.tasks.filter((t) => t.status === "failed").length;
  stat("timing-calls", number(tl.tasks.length), `${number(failed)} failed`);

  const percent = Math.round(impact.faster * 100);
  const best = Math.max(1, ...impact.rows.map((r) => r.savedMs));
  const head = el(
    "thead",
    {},
    el("tr", {}, el("th", { text: `${percent}% faster:` }), el("th", { text: "Saves" }), el("th", { text: "Share" }), el("th", { text: "Makespan" })),
  );
  const body = el("tbody");
  for (const row of impact.rows) {
    const saved = Math.max(0, row.savedMs);
    const bar = el("span", { class: "saved-bar" });
    bar.style.width = `${Math.round((saved / best) * 80)}px`;
    const tr = el(
      "tr",
      { class: row.scope === "all" || row.scope === "concurrency" ? "reference" : "clickable" },
      el("td", { text: row.label }),
      el("td", {}, bar, document.createTextNode(row.savedMs < 0 ? `+${duration(-row.savedMs)} slower` : duration(saved))),
      el("td", { text: `${(row.savedShare * 100).toFixed(1)}%` }),
      el("td", { text: duration(row.makespanMs) }),
    );
    if (row.scope === "kind" && row.kind) {
      const ids = tl.tasks.filter((t) => t.kind === row.kind).flatMap((t) => t.resources);
      tr.title = "Show these resources on the graphs";
      tr.addEventListener("click", () => handlers.highlight(ids));
    } else if (row.scope === "task" && row.task) {
      const task = tl.byId.get(row.task);
      tr.title = "Show this resource";
      if (task?.resources[0]) tr.addEventListener("click", () => handlers.select(task.resources[0]));
    }
    body.append(tr);
  }
  impactTable.replaceChildren(head, body);
  byId("impact-method").textContent =
    `How: the recorded dependency graph is scheduled again with the same concurrency (${tl.concurrency}), each call starting as soon as ` +
    `what it needs is done and a slot is free, with the chosen calls ${percent}% faster. Savings are against that model ` +
    `of the recorded run (${duration(impact.baselineMs)}; recorded ${duration(impact.recordedMs)}). Single calls are the ` +
    `longest on the critical path. The two grey rows are references: every call faster, and twice the slots.`;

  const kindHead = el(
    "thead",
    {},
    el(
      "tr",
      {},
      ...["Kind", "Calls", "Resources", "Total", "Mean", "p95", "Waits for deps", "Waits for a slot", "On critical path"].map((text) =>
        el("th", { text }),
      ),
    ),
  );
  const kindBody = el("tbody");
  for (const k of kinds) {
    const tr = el(
      "tr",
      { class: "clickable", title: "Show these resources on the graphs" },
      el("td", { text: k.kind }),
      el("td", { text: number(k.calls) + (k.failed ? ` (${number(k.failed)} failed)` : "") }),
      el("td", { text: number(k.resources) }),
      el("td", { text: duration(k.totalMs) }),
      el("td", { text: duration(k.meanMs) }),
      el("td", { text: duration(k.p95Ms) }),
      el("td", { text: duration(k.waitDependenciesMs) }),
      el("td", { text: duration(k.waitSlotMs) }),
      el("td", { text: k.criticalCalls ? `${duration(k.criticalMs)} (${k.criticalCalls})` : "–" }),
    );
    const ids = tl.tasks.filter((t) => t.kind === k.kind).flatMap((t) => t.resources);
    tr.addEventListener("click", () => handlers.highlight(ids));
    kindBody.append(tr);
  }
  kindTable.replaceChildren(kindHead, kindBody);
}
