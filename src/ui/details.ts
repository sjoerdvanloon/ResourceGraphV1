// The details panel: one resource with its links and every call, attempt by attempt, on a small timeline.
import type { GraphStore, ResourceRecord, CallRecord } from "../core/store.ts";
import { duration, el, offset, STATE_LABELS } from "./dom.ts";

export interface DetailsActions {
  select(id: string): void;
  focus(id: string): void;
  highlight(ids: string[]): void;
  close(): void;
}

const MAX_LINKS = 24;
const MAX_CALLS = 20;

export function renderDetails(panel: HTMLElement, store: GraphStore, id: string | null, actions: DetailsActions): void {
  const r = id ? store.resources.get(id) : undefined;
  if (!r) {
    panel.replaceChildren(
      el("h2", { text: "Details" }),
      el("p", { class: "hint", text: "Choose a node to see its calls, their timings and retries." }),
    );
    return;
  }
  const origin = store.stats.firstTs;
  const state = el("span", { class: `chip state-${r.state}`, text: STATE_LABELS[r.state] });
  const close = el("button", { class: "small", text: "Close", attrs: { type: "button" } });
  close.addEventListener("click", () => actions.close());
  const zoom = el("button", { class: "small", text: "Zoom to", attrs: { type: "button" } });
  zoom.addEventListener("click", () => actions.focus(r.id));
  const path = el("button", { class: "small", text: "Path to root", attrs: { type: "button" } });
  path.addEventListener("click", () => actions.highlight(store.pathToRoot(r.id)));

  const list = el("dl");
  const row = (term: string, value: Node | string) => list.append(el("dt", { text: term }), el("dd", {}, value));
  row("Id", el("code", { text: r.id }));
  row("Type", r.placeholder ? `${r.type} (not announced by resource.discovered)` : r.type);
  row("Depth", String(r.depth));
  if (r.parent) row("Parent", links(store, [r.parent], actions));
  if (r.via) row("Found by", el("code", { text: r.via }));
  row("Discovered", offset(r.discoveredAt, origin));
  if (r.firstStart !== undefined) row("First call", offset(r.firstStart, origin));
  if (r.lastEnd !== undefined && r.firstStart !== undefined) row("Total", duration(r.lastEnd - r.firstStart));
  if (r.firstStart !== undefined) row("Waited", duration(r.firstStart - r.discoveredAt));
  if (r.children.length) row(`Children (${r.children.length})`, links(store, r.children, actions));
  if (r.dependsOn.length) row(`Depends on (${r.dependsOn.length})`, links(store, r.dependsOn, actions));
  if (r.dependedBy.length) row(`Needed by (${r.dependedBy.length})`, links(store, r.dependedBy, actions));

  const calls = r.calls.map((c) => store.calls.get(c)).filter((c): c is CallRecord => c !== undefined);
  const callSection = el("section", {}, el("h3", { text: calls.length ? `Calls (${calls.length})` : "No calls yet" }));
  for (const call of calls.slice(-MAX_CALLS)) callSection.append(renderCall(call, store));
  if (calls.length > MAX_CALLS) callSection.append(el("p", { class: "hint", text: `Showing the last ${MAX_CALLS}.` }));

  panel.replaceChildren(
    el("h2", { text: "Details" }),
    el("div", { class: "title" }, el("strong", { text: r.label ?? r.id }), state),
    el("div", { class: "buttons" }, zoom, path, close),
    list,
    callSection,
  );
}

function links(store: GraphStore, ids: string[], actions: DetailsActions): HTMLElement {
  const box = el("div", { class: "links" });
  for (const id of ids.slice(0, MAX_LINKS)) {
    const target: ResourceRecord | undefined = store.resources.get(id);
    const button = el("button", { text: target?.label ?? id, title: `${id} · ${target ? STATE_LABELS[target.state] : ""}`, attrs: { type: "button" } });
    button.addEventListener("click", () => actions.select(id));
    box.append(button);
  }
  if (ids.length > MAX_LINKS) box.append(el("span", { class: "hint", text: `and ${ids.length - MAX_LINKS} more` }));
  return box;
}

function renderCall(call: CallRecord, store: GraphStore): HTMLElement {
  const origin = store.stats.firstTs;
  const end = call.end ?? store.stats.lastTs ?? call.start;
  const total = Math.max(1, end - call.start);
  const status = call.status === "running" ? "running" : call.status;
  const head = el(
    "div",
    { class: "call-head" },
    el("code", { text: call.label ?? call.id }),
    el("span", { text: `${status} · ${duration(end - call.start)}${call.attempts.length > 1 ? ` · ${call.attempts.length - 1} retr${call.attempts.length === 2 ? "y" : "ies"}` : ""}` }),
  );
  const timeline = el("div", { class: "timeline", attrs: { "aria-hidden": "true" } });
  const table = el("table", { class: "attempts" });
  table.append(el("tr", {}, el("th", { text: "#" }), el("th", { text: "Start" }), el("th", { text: "Took" }), el("th", { text: "Result" })));
  call.attempts.forEach((a, index) => {
    const aEnd = a.end ?? end;
    const last = index === call.attempts.length - 1;
    const result = a.error ?? (a.end === undefined ? "running" : last && call.status === "succeeded" ? "ok" : "");
    const bar = el("span", { class: a.error ? "err" : a.end === undefined ? "run" : "" });
    bar.style.left = `${((a.start - call.start) / total) * 100}%`;
    bar.style.width = `${(Math.max(0, aEnd - a.start) / total) * 100}%`;
    timeline.append(bar);
    table.append(
      el(
        "tr",
        {},
        el("td", { text: String(index + 1) }),
        el("td", { text: offset(a.start, origin) }),
        el("td", { text: duration(aEnd - a.start) }),
        el("td", { text: result }),
      ),
    );
  });
  return el("div", { class: "call" }, head, timeline, table);
}
