// One run, opened from the Runs list: the head above the live graph (back to the list, what it is, how it is going,
// "Destroy this run") and the "Handed over" tab (final names and external ids, or what was torn down, and the tests).
// The graph, steps, waterfall and timing themselves are main.ts's run tools.
import { seconds } from "../../core/arrange/insights.ts";
import { actionOf, runSourceLabel, runStatus, RUN_STATUS_LABELS, RUN_STATUS_TONES, type RunStatus } from "../../core/arrange/requests.ts";
import { runView, type HandedItem } from "../../core/arrange/summary.ts";
import type { GraphEvent } from "../../core/events.ts";
import type { StoredRun } from "../../core/runs.ts";
import { el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";
import { badge } from "./arrangements-page.ts";

const TESTS_SHOWN = 8;

export class RunPage {
  readonly #head: HTMLElement;
  readonly #handed: HTMLElement;
  readonly #app: ArrangeApp;
  /** The opened run; null while following a live stream. */
  #run: StoredRun | null = null;
  #status = "";
  #headKey = "";

  constructor(head: HTMLElement, handed: HTMLElement, app: ArrangeApp) {
    this.#head = head;
    this.#handed = handed;
    this.#app = app;
  }

  get runId(): string | undefined {
    return this.#run?.id;
  }

  get run(): StoredRun | null {
    return this.#run;
  }

  show(run: StoredRun | null): void {
    this.#run = run;
    this.#status = "";
    this.renderHead(true);
  }

  setStatus(text: string): void {
    this.#status = text;
    this.renderHead(true);
  }

  /** The run's status now: running while the run tools still play it or a stream is open. */
  #state(): { status: RunStatus | null; progress: string } {
    const now = this.#app.deps.current();
    const mine = now && (this.#run ? now.runId === this.#run.id : now.live);
    if (mine && now.waiting !== undefined) return { status: null, progress: now.waiting };
    if (mine && now.playing) {
      const settled = now.settled;
      const total = now.total ?? now.resources;
      const verb = now.action === "destroy" ? `${now.byState.deleted} deleted` : `${now.byState.done} done`;
      return { status: "running", progress: `${verb} · ${now.inFlight} call${now.inFlight === 1 ? "" : "s"} in flight · ${settled} of ${total} settled${now.byState.failed ? ` · ${now.byState.failed} failed` : ""}` };
    }
    if (!this.#run) return { status: null, progress: "Not connected yet: press Connect." };
    return { status: runStatus(this.#run), progress: "" };
  }

  /** Redraws the head when something it shows changed (called from the frame loop). */
  renderHead(force = false): void {
    const run = this.#run;
    const { status, progress } = this.#state();
    const key = `${run?.id}|${status}|${progress}|${this.#status}`;
    if (!force && key === this.#headKey) return;
    this.#headKey = key;
    const action = run ? actionOf(run) : this.#app.deps.current()?.action;
    const back = el("button", { class: "linklike run-back", text: "← All runs", attrs: { type: "button" } });
    back.addEventListener("click", () => this.#app.closeRun());
    const buttons: HTMLElement[] = [];
    const destroyedBy = run && action === "arrange" ? this.#app.destroyedBy(run) : undefined;
    if (destroyedBy) {
      const link = el("button", { class: "linklike", text: "Destroyed by a later run", title: destroyedBy.name, attrs: { type: "button" } });
      link.addEventListener("click", () => void this.#app.openRunView(destroyedBy.id, false));
      buttons.push(link);
    } else if (run && run.source === "simulated" && action === "arrange" && status !== "running") {
      // Only what was simulated can be destroyed from here; a worker's data is torn down by that worker.
      const destroy = el("button", { class: "danger", text: "Destroy this run", title: "Send a destroy request for everything this run made (simulated)", attrs: { type: "button" } });
      destroy.addEventListener("click", () => void this.#app.destroyRun(run.id));
      buttons.push(destroy);
    }
    if (run && action && status !== "running") {
      const download = el("button", { text: "Download the result", attrs: { type: "button" } });
      download.addEventListener("click", () => this.#app.downloadResult(run));
      buttons.push(download);
    }
    if (run && status !== "running") {
      const remove = el("button", { text: "Delete this run", title: "Delete this run from this browser", attrs: { type: "button" } });
      remove.addEventListener("click", () => void this.#app.deleteRun(run.id));
      buttons.push(remove);
    }
    const when = run ? new Date(run.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
    const meta = run ? [runSourceLabel(run), `started ${when}`, `${run.summary.resources} resources`, status === "running" ? null : seconds(run.summary.makespanMs)].filter(Boolean).join(" · ") : "Events from a runner's stream (Live tab)";
    this.#head.replaceChildren(
      back,
      el(
        "div",
        { class: "run-head-main" },
        el("div", { class: "run-head-title" }, el("h2", { text: run?.name ?? this.#app.deps.current()?.name ?? "Live stream" }), el("p", { class: "hint", text: meta })),
        buttons.length ? el("div", { class: "run-head-actions" }, ...buttons) : null,
      ),
      el(
        "p",
        { class: "run-head-status", attrs: { role: "status" } },
        action && status ? badge(action === "destroy" ? "Destroy" : "Arrange", action === "destroy" ? "warning" : "info") : null,
        status ? badge(RUN_STATUS_LABELS[status], RUN_STATUS_TONES[status]) : null,
        progress ? el("span", { class: "hint", text: ` ${progress}` }) : null,
      ),
      ...(this.#status ? [el("p", { class: "hint ar-status", text: this.#status })] : []),
    );
  }

  /** The "Handed over" tab. */
  renderHanded(): void {
    const run = this.#run;
    const events = run ? run.events : this.#app.deps.liveEvents();
    if (!events.length) {
      this.#handed.replaceChildren(el("p", { class: "hint", text: "Nothing yet: the handover appears as items settle." }));
      return;
    }
    const info = events.find((e) => e.event === "run.info");
    const arrangementId = info?.event === "run.info" ? info.arrangement : undefined;
    const arrangement = this.#app.state.arrangements.find((a) => a.id === arrangementId);
    const view = runView(events, arrangement, this.#app.state.blocks);
    const destroy = (run ? actionOf(run) : info?.event === "run.info" ? info.action : undefined) === "destroy";
    const order = view.waves.flatMap((w) => w.steps.map((s) => s.node));
    if (destroy) {
      const deleted = view.handed.filter((i) => i.action === "deleted").length;
      const failed = view.handed.filter((i) => i.action === "failed").length;
      const sentence = failed
        ? `${deleted} of ${view.handed.length} deleted in ${seconds(view.makespanMs)}; ${failed} could not be deleted and are still there.`
        : `All ${deleted} deleted in ${seconds(view.makespanMs)}, deepest first. What the arrange run reused stays.`;
      this.#handed.replaceChildren(el("p", { class: "headline", text: sentence }), el("section", { class: "panel ar-handed", attrs: { "aria-label": "Torn down" } }, el("h3", { text: "Torn down" }), this.#handles(view.handed, [...order].reverse())));
      return;
    }
    const sentence = el("p", { class: "headline" }, el("span", { class: "dev-only", text: view.sentence }), el("span", { class: "simple-only", text: view.simpleSentence }));
    this.#handed.replaceChildren(sentence, ...this.#handedTo(view.handed, order, view.tests, events));
  }

  #handedTo(items: readonly HandedItem[], order: readonly string[], tests: { test: string; got?: string; result: string }[], events: readonly GraphEvent[]): HTMLElement[] {
    const testsTable = el("table", { class: "table ar-tests" }, el("thead", {}, el("tr", {}, el("th", { text: "Test", attrs: { scope: "col" } }), el("th", { text: "Got", attrs: { scope: "col" } }), el("th", { text: "Result", attrs: { scope: "col" } }))));
    const body = el("tbody");
    for (const t of tests.slice(0, TESTS_SHOWN))
      body.append(el("tr", {}, el("td", { text: t.test }), el("td", { class: "ar-got", text: t.got ?? "" }), el("td", {}, badge(t.result === "passed" ? "Passed" : t.result === "failed" ? "Failed" : "Skipped", t.result === "passed" ? "good" : t.result === "failed" ? "bad" : "muted"))));
    testsTable.append(body);
    const source = events.some((e) => e.event === "run.info" && e.source === "recorded") ? "What the runner reported." : "Simulated tests with made-up names.";
    const more = tests.length > TESTS_SHOWN ? `and ${tests.length - TESTS_SHOWN} more tests · a failed test links back to exactly what it was given` : "";
    return [
      el(
        "section",
        { class: "panel ar-handed", attrs: { "aria-label": "Handed to the tests" } },
        el("h3", { text: "Handed to the tests" }),
        this.#handles(items, order),
        tests.length ? el("h3", { text: "The tests" }) : null,
        tests.length ? el("p", { class: "hint", text: source }) : null,
        tests.length ? el("div", { class: "arr-table-wrap" }, testsTable) : null,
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
      const deleted = list.filter((i) => i.action === "deleted").length;
      const how = failed
        ? badge(`Failed · ${failed}`, "bad")
        : deleted === list.length
          ? badge("Deleted", "muted")
          : reused === list.length
            ? badge(first.via === "skip" ? "Already there" : "Reused", "info")
            : reused
              ? badge(`${reused} reused`, "info")
              : badge("Created", "good");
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
}
