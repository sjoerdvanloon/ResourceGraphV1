// Arrange runs: one run as waves of step cards with a state, a timeline of waiting and creating, the plain sentence,
// and what was handed to the tests (final names and external ids). Opens an ArrangeRequest file (its plan, before
// anything runs) or an ArrangeResult file (its run and handover). The run tools are its Details, for developers.
import { resolve, REUSE_LABELS } from "../../core/arrange/blueprint.ts";
import { parseArrangeRequest, parseArrangeResult, planRequest, type ArrangeRequest, type ArrangeResult, type RequestPlan } from "../../core/arrange/contract.ts";
import { arrangementOf } from "../../core/arrange/history.ts";
import { seconds } from "../../core/arrange/insights.ts";
import { runView, STEP_STATE_LABELS, STEP_STATE_TONES, type HandedItem, type RunView } from "../../core/arrange/summary.ts";
import type { GraphEvent } from "../../core/events.ts";
import type { StoredRun } from "../../core/runs.ts";
import { byId, el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";
import { badge } from "./arrangements-page.ts";

const TESTS_SHOWN = 8;

const RESULT_STATUS_LABELS: Record<ArrangeResult["status"], string> = { queued: "Queued", running: "Running", ready: "Ready", failed: "Failed", "cleaned-up": "Cleaned up", destroyed: "Destroyed" };

type Shown = { kind: "run"; run: StoredRun } | { kind: "plan"; request: ArrangeRequest; plan: RequestPlan } | { kind: "result"; result: ArrangeResult };

export class RunPage {
  readonly #root: HTMLElement;
  readonly #app: ArrangeApp;
  #shown: Shown | null = null;
  #status = "";

  constructor(root: HTMLElement, app: ArrangeApp) {
    this.#root = root;
    this.#app = app;
  }

  get runId(): string | undefined {
    return this.#shown?.kind === "run" ? this.#shown.run.id : undefined;
  }

  showRun(run: StoredRun): void {
    this.#shown = { kind: "run", run };
    this.#status = "";
    this.render();
  }

  render(): void {
    const head = this.#head();
    const shown = this.#shown;
    if (!shown) {
      this.#root.replaceChildren(head, el("p", { class: "hint", text: "No arrange run yet: choose Arrange now on a blueprint, or open a request or result file." }));
      return;
    }
    if (shown.kind === "plan") this.#root.replaceChildren(head, ...this.#plan(shown.request, shown.plan));
    else if (shown.kind === "result" && !shown.result.events?.length) this.#root.replaceChildren(head, ...this.#resultOnly(shown.result));
    else {
      const events = shown.kind === "run" ? shown.run.events : shown.result.events!;
      const id = shown.kind === "run" ? arrangementOf(shown.run) : shown.result.arrangement.id;
      const arrangement = this.#app.state.arrangements.find((a) => a.id === id);
      const view = runView(events, arrangement, this.#app.state.blocks);
      const from = shown.kind === "result" ? `Request ${shown.result.requestId} · run ${shown.result.runId}` : undefined;
      this.#root.replaceChildren(head, ...this.#run(view, shown.kind === "run" ? shown.run : undefined, events, from));
    }
  }

  #head(): HTMLElement {
    const pick = el("select", { attrs: { "aria-label": "Arrange run" } });
    const runs = this.#app.state.metas.filter((m) => arrangementOf(m)).slice(0, 80);
    if (this.#shown && this.#shown.kind !== "run") pick.append(el("option", { text: this.#shown.kind === "plan" ? "The opened request" : "The opened result", attrs: { value: "" } }));
    for (const m of runs) pick.append(el("option", { text: `${m.name} · ${new Date(m.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`, attrs: { value: m.id } }));
    pick.value = this.runId ?? "";
    pick.addEventListener("change", () => pick.value && void this.#app.openRunView(pick.value));
    const file = el("input", { attrs: { type: "file", accept: ".json,application/json", "aria-label": "Open a request or result file" } });
    file.hidden = true;
    const open = el("button", { text: "Open a request or result", attrs: { type: "button" } });
    open.addEventListener("click", () => file.click());
    file.addEventListener("change", () => void this.#open(file));
    const details = el("button", { class: "dev-only", text: this.#app.detailsOpen ? "Hide details" : "Details", title: "The run tools: steps, graphs, waterfall, timing, saved runs", attrs: { type: "button", "aria-expanded": String(this.#app.detailsOpen) } });
    details.addEventListener("click", () => this.#app.toggleDetails());
    return el(
      "div",
      { class: "ar-head" },
      el("label", { class: "field inline" }, el("span", { text: "Run" }), pick),
      el("div", { class: "ar-head-actions" }, open, file, details),
      this.#status ? el("p", { class: "hint ar-status", text: this.#status, attrs: { role: "status" } }) : null,
    );
  }

  async #open(input: HTMLInputElement): Promise<void> {
    const f = input.files?.[0];
    input.value = "";
    if (!f) return;
    let json: unknown;
    try {
      json = JSON.parse(await f.text());
    } catch {
      this.#status = `"${f.name}" is not JSON.`;
      this.render();
      return;
    }
    const format = (json as { format?: unknown } | null)?.format;
    if (format === "resourcegraph.arrange-request") {
      const parsed = parseArrangeRequest(json);
      if (!parsed.ok) {
        this.#status = `"${f.name}" is not a valid request: ${parsed.errors.join(" ")}`;
        this.render();
        return;
      }
      const plan = planRequest(parsed.request, this.#app.state);
      if ("errors" in plan) {
        this.#status = `The request cannot be planned: ${plan.errors.join(" ")}`;
        this.render();
        return;
      }
      this.#shown = { kind: "plan", request: parsed.request, plan };
      this.#status = `Opened the request "${parsed.request.requestId}": nothing has run yet.`;
    } else if (format === "resourcegraph.arrange-result") {
      const parsed = parseArrangeResult(json);
      if (!parsed.ok) {
        this.#status = parsed.error;
        this.render();
        return;
      }
      this.#shown = { kind: "result", result: parsed.result };
      this.#status = `Opened the result of "${parsed.result.requestId}" (${parsed.result.status}).`;
      if (parsed.result.events?.length) await this.#app.saveOpenedResult(parsed.result);
    } else this.#status = `"${f.name}" is neither an arrange request nor an arrange result.`;
    this.render();
  }

  #run(view: RunView, run: StoredRun | undefined, events: readonly GraphEvent[], origin?: string): HTMLElement[] {
    const pipeline = run?.settings?.pipeline;
    const tests = run?.settings?.tests ?? view.tests.length;
    const from = origin ?? (pipeline !== undefined ? `Pipeline ${pipeline}` : run?.name.split(" · ").slice(1).join(" · ") || null);
    const meta = [from ? from.charAt(0).toUpperCase() + from.slice(1) : null, view.suite ? `${view.suite} suite` : null, `${tests} test${tests === 1 ? "" : "s"}`, view.revision ? `blueprint revision ${view.revision}` : null].filter(Boolean).join(" · ");
    const title = el(
      "div",
      { class: "ar-title" },
      el("h2", { text: view.name }),
      el("p", { class: "hint", text: meta }),
      el("p", { class: "ar-status-line" }, badge(view.ready ? "Ready" : "Not ready", view.ready ? "good" : "bad"), el("strong", { text: ` ${seconds(view.makespanMs)}` }), el("span", { class: "hint", text: " to arrange" })),
    );
    const sentence = el("p", { class: "headline" }, el("span", { class: "dev-only", text: view.sentence }), el("span", { class: "simple-only", text: view.simpleSentence }));
    return [title, sentence, this.#waves(view), this.#timeline(view), ...this.#handed(view, events)];
  }

  #waves(view: RunView): HTMLElement {
    const box = el("section", { class: "ar-waves", attrs: { "aria-label": "Waves" } });
    for (const w of view.waves) {
      const col = el("div", { class: "ar-wave" }, el("h3", { text: `Wave ${w.wave}` }), el("p", { class: "hint", text: w.wave === 1 ? "needs nothing" : `needs wave ${w.wave - 1}` }));
      for (const s of w.steps) {
        const calls = s.calls ? `${s.calls} call${s.calls === 1 ? "" : "s"}` : "no calls";
        col.append(
          el(
            "div",
            { class: `ar-step${s.critical ? " critical" : ""}`, title: s.critical ? "Ends last in its wave: the next wave waits for it" : undefined },
            el("div", { class: "ar-step-top" }, el("strong", { text: s.label }), badge(STEP_STATE_LABELS[s.state], STEP_STATE_TONES[s.state])),
            el("p", { class: "hint", text: `${s.kind} ×${s.items} · ${calls}${s.retries ? ` · ${s.retries} retr${s.retries === 1 ? "y" : "ies"}` : ""}${s.busyMs ? ` · ${seconds(s.busyMs)}` : ""}` }),
            s.reused && s.created ? el("p", { class: "hint", text: `${s.reused} reused, ${s.created} created` }) : null,
          ),
        );
      }
      box.append(col);
    }
    return box;
  }

  #timeline(view: RunView): HTMLElement {
    const total = Math.max(1, view.makespanMs);
    const rows = view.waves.flatMap((w) => w.steps).sort((a, b) => a.waitMs + a.busyMs - (b.waitMs + b.busyMs) || a.wave - b.wave);
    const list = el("div", { class: "ar-timeline" });
    for (const s of rows) {
      const pct = (ms: number) => `${Math.max(0, Math.min(100, (ms / total) * 100)).toFixed(2)}%`;
      list.append(
        el(
          "div",
          { class: "ar-tl-row" },
          el("span", { class: "ar-tl-name", text: s.label }),
          el(
            "span",
            { class: "ar-tl-track" },
            el("span", { class: "ar-tl-wait", attrs: { style: `width:${pct(s.waitMs)}` } }),
            el("span", { class: `ar-tl-busy state-${s.state}`, attrs: { style: `width:${s.busyMs ? pct(s.busyMs) : "2px"}` } }),
          ),
          el("span", { class: "ar-tl-time", text: s.busyMs ? seconds(s.busyMs) : "0 s" }),
        ),
      );
    }
    return el(
      "section",
      { class: "panel ar-timeline-panel dev-only", attrs: { "aria-label": "Timeline" } },
      el("h3", { text: "Timeline" }),
      list,
      el("p", { class: "hint ar-legend" }, el("span", { class: "ar-key busy" }), " creating ", el("span", { class: "ar-key wait" }), " waiting for what it needs"),
    );
  }

  #handed(view: RunView, events: readonly GraphEvent[]): HTMLElement[] {
    const testsTable = el("table", { class: "table ar-tests" }, el("thead", {}, el("tr", {}, el("th", { text: "Test", attrs: { scope: "col" } }), el("th", { text: "Got", attrs: { scope: "col" } }), el("th", { text: "Result", attrs: { scope: "col" } }))));
    const body = el("tbody");
    for (const t of view.tests.slice(0, TESTS_SHOWN))
      body.append(el("tr", {}, el("td", { text: t.test }), el("td", { class: "ar-got", text: t.got ?? "" }), el("td", {}, badge(t.result === "passed" ? "Passed" : t.result === "failed" ? "Failed" : "Skipped", t.result === "passed" ? "good" : t.result === "failed" ? "bad" : "muted"))));
    testsTable.append(body);
    const source = events.some((e) => e.event === "run.info" && e.source === "recorded") ? "What the runner reported." : "Simulated tests with made-up names.";
    const more = view.tests.length > TESTS_SHOWN ? `and ${view.tests.length - TESTS_SHOWN} more tests · a failed test links back to exactly what it was given` : "";
    return [
      el(
        "section",
        { class: "panel ar-handed", attrs: { "aria-label": "Handed to the tests" } },
        el("h3", { text: "Handed to the tests" }),
        this.#handles(view.handed, view.waves.flatMap((w) => w.steps.map((s) => s.node))),
        view.tests.length ? el("h3", { text: "The tests" }) : null,
        view.tests.length ? el("p", { class: "hint", text: source }) : null,
        view.tests.length ? el("div", { class: "arr-table-wrap" }, testsTable) : el("p", { class: "hint", text: "No tests reported for this run." }),
        more ? el("p", { class: "hint", text: more }) : null,
      ),
    ];
  }

  /** One row per handle: the first item's final name and external id, and how many. */
  #handles(items: readonly HandedItem[], nodeOrder: readonly string[] = []): HTMLElement {
    if (!items.length) return el("p", { class: "hint", text: "This run has no item reports (arrange.item), so final names and ids are unknown." });
    const byHandle = new Map<string, HandedItem[]>();
    const rank = (node: string) => {
      const i = nodeOrder.indexOf(node);
      return i < 0 ? nodeOrder.length : i;
    };
    const sorted = [...items].sort((a, b) => rank(a.node) - rank(b.node) || a.key.localeCompare(b.key, "en", { numeric: true }));
    for (const i of sorted) byHandle.set(i.handle, [...(byHandle.get(i.handle) ?? []), i]);
    const table = el(
      "table",
      { class: "table ar-handles" },
      el("thead", {}, el("tr", {}, ...["Handle", "Name", "External id", "How"].map((h) => el("th", { text: h, attrs: { scope: "col" } })))),
    );
    const body = el("tbody");
    for (const [handle, list] of byHandle) {
      const first = list[0];
      const failed = list.filter((i) => i.action === "failed").length;
      const reused = list.filter((i) => i.action === "reused").length;
      const how = failed ? badge(`Failed · ${failed}`, "bad") : reused === list.length ? badge(first.via === "skip" ? "Already there" : "Reused", "info") : reused ? badge(`${reused} reused`, "info") : badge("Created", "good");
      body.append(
        el(
          "tr",
          {},
          el("td", {}, el("code", { text: `env.${handle}${list.length > 1 ? "[0]" : ""}` })),
          el("td", { text: list.length > 1 ? `${first.name} (+${list.length - 1})` : first.name }),
          el("td", {}, el("code", { text: first.externalId ?? "–" })),
          el("td", {}, how),
        ),
      );
    }
    table.append(body);
    return el("div", { class: "arr-table-wrap" }, table);
  }

  #plan(request: ArrangeRequest, plan: RequestPlan): HTMLElement[] {
    const run = el("button", { class: "primary", text: "Arrange it here (simulated)", attrs: { type: "button" } });
    run.addEventListener("click", () => void this.#app.arrangeRequest(request, plan));
    const waves = el("section", { class: "ar-waves", attrs: { "aria-label": "Planned waves" } });
    for (let w = 1; w <= plan.resolved.waves; w++) {
      const col = el("div", { class: "ar-wave" }, el("h3", { text: `Wave ${w}` }), el("p", { class: "hint", text: w === 1 ? "needs nothing" : `needs wave ${w - 1}` }));
      for (const n of plan.resolved.nodes.filter((x) => x.kind && x.wave === w)) {
        const items = plan.items.filter((i) => i.node === n.id);
        col.append(
          el(
            "div",
            { class: "ar-step" },
            el("div", { class: "ar-step-top" }, el("strong", { text: n.label }), badge("Planned", "muted")),
            el("p", { class: "hint", text: `${n.kind} ×${n.count} · ${REUSE_LABELS[n.reuse].toLowerCase()}` }),
            el("p", { class: "ar-names", text: items.length > 2 ? `${items[0].name}, ${items[1].name} … ${items[items.length - 1].name}` : items.map((i) => i.name).join(", ") }),
          ),
        );
      }
      waves.append(col);
    }
    const scope = [`pipeline ${request.scope.pipeline}`, request.scope.suite ? `suite ${request.scope.suite}` : null, request.scope.test ? `test ${request.scope.test}` : null].filter(Boolean).join(" · ");
    return [
      el(
        "div",
        { class: "ar-title" },
        el("h2", { text: `${plan.arrangement.name}: the plan` }),
        el("p", { class: "hint", text: `Request ${request.requestId} · ${scope} · environment ${request.environment} · run tag ${plan.naming.run}` }),
        el("p", { class: "ar-status-line" }, badge("Not run", "muted"), el("span", { class: "hint", text: ` ${plan.items.length} items in ${plan.resolved.waves} waves, with the names they will get` })),
        el("div", { class: "bp-actions" }, run),
      ),
      waves,
    ];
  }

  #resultOnly(result: ArrangeResult): HTMLElement[] {
    const items: HandedItem[] = result.resources.map((r) => ({ key: r.key, node: r.node, handle: r.handle, name: r.name, externalId: r.externalId, action: r.action, via: r.via }));
    // In the blueprint's order when the arrangement is known here, else in the result's order.
    const known = this.#app.state.arrangements.find((a) => a.id === result.arrangement.id);
    const resolved = known ? resolve(known, this.#app.state.blocks) : undefined;
    const order = resolved && !resolved.errors.length ? [...resolved.nodes].sort((a, b) => a.wave - b.wave).map((n) => n.id) : [...new Set(items.map((i) => i.node))];
    const ended = result.endedAt ? new Date(result.endedAt) : undefined;
    const when = ended && !Number.isNaN(ended.getTime()) ? ` · ended ${ended.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}` : "";
    const word = RESULT_STATUS_LABELS[result.status];
    return [
      el(
        "div",
        { class: "ar-title" },
        el("h2", { text: result.arrangement.name }),
        el("p", { class: "hint", text: `Request ${result.requestId} · run ${result.runId}${when}` }),
        el("p", { class: "ar-status-line" }, badge(word, result.status === "ready" ? "good" : result.status === "failed" ? "bad" : "info")),
      ),
      el("section", { class: "panel ar-handed" }, el("h3", { text: "Handed to the tests" }), el("p", { class: "hint", text: "This result has no events, so only the handover is shown." }), this.#handles(items, order)),
      ...(result.errors.length ? [el("div", { class: "bp-errors" }, el("ul", {}, ...result.errors.map((e) => el("li", { text: e.message }))))] : []),
    ];
  }
}

/** Shows or hides the run tools under the run screen. */
export function setDetails(open: boolean): void {
  byId("run-details").hidden = !open;
}
