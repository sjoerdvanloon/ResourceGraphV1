// The home page: the requests Resource Graph received (arrange or destroy), newest first, with the one running now
// above them, and the ways in for now: simulate a request, open a file, or follow a runner's live stream.
import { seconds } from "../../core/arrange/insights.ts";
import { actionOf, runSourceLabel, runStatus, RUN_STATUS_LABELS, RUN_STATUS_TONES } from "../../core/arrange/requests.ts";
import type { RunMeta } from "../../core/runs.ts";
import { el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";
import { badge } from "./arrangements-page.ts";
import { WorkerRuns } from "./worker-runs.ts";

const SHOWN = 40;

export class RunsHome {
  readonly #root: HTMLElement;
  readonly #app: ArrangeApp;
  readonly #worker: WorkerRuns;
  #status = "";
  #all = false;
  #choice = "";
  #nowKey = "";
  #nowBox: HTMLElement | null = null;

  constructor(root: HTMLElement, app: ArrangeApp) {
    this.#root = root;
    this.#app = app;
    this.#worker = new WorkerRuns((stream) => app.openLiveView(stream, true), app.deps.session);
  }

  setStatus(text: string): void {
    this.#status = text;
    this.render();
  }

  render(): void {
    this.#nowKey = "";
    this.#nowBox = el("div", { class: "runs-now-slot" });
    this.#root.replaceChildren(
      el(
        "div",
        { class: "ar-title" },
        el("h2", { text: "Runs" }),
        el("p", { class: "hint", text: "Requests to arrange or destroy test data, as a calling system sends them. Resource Graph runs each in the background; open one to watch it live." }),
      ),
      this.#waysIn(),
      ...(this.#status ? [el("p", { class: "hint ar-status", text: this.#status, attrs: { role: "status" } })] : []),
      this.#nowBox,
      this.#worker.element,
      this.#table(),
    );
    this.tick();
  }

  /** Keeps "Running now" up to date (called from the frame loop). */
  tick(): void {
    const box = this.#nowBox;
    if (!box) return;
    const now = this.#app.deps.current();
    const key = now ? `${now.runId}|${now.playing}|${now.resources}|${now.inFlight}|${now.byState.done}|${now.byState.deleted}|${now.byState.failed}` : "";
    if (key === this.#nowKey) return;
    const finished = this.#nowKey && !now?.playing;
    this.#nowKey = key;
    if (finished) {
      // The run just ended: its row's status changes too.
      this.render();
      return;
    }
    if (!now?.playing) {
      box.replaceChildren();
      return;
    }
    const settled = now.settled;
    const total = Math.max(1, now.total ?? now.resources);
    const watch = el("button", { class: "primary", text: "Watch", attrs: { type: "button" } });
    watch.addEventListener("click", () => (now.runId ? void this.#app.openRunView(now.runId, false) : this.#app.openLiveView()));
    box.replaceChildren(
      el(
        "section",
        { class: "panel runs-now", attrs: { "aria-label": "Running now" } },
        el(
          "div",
          { class: "runs-now-top" },
          el("div", {}, el("h3", { text: "Running now" }), el("p", { class: "runs-now-name", text: now.name })),
          watch,
        ),
        el("div", { class: "runs-now-bar", attrs: { role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(total), "aria-valuenow": String(settled), "aria-label": "Settled resources" } }, el("span", { attrs: { style: `width:${Math.min(100, (settled / total) * 100).toFixed(1)}%` } })),
        el(
          "p",
          { class: "hint" },
          badge(now.action === "destroy" ? "Destroy" : "Arrange", now.action === "destroy" ? "warning" : "info"),
          ` ${now.action === "destroy" ? `${now.byState.deleted} deleted` : `${now.byState.done} done`} · ${now.inFlight} in flight · ${settled} of ${total} settled${now.byState.failed ? ` · ${now.byState.failed} failed` : ""}`,
        ),
      ),
    );
  }

  #waysIn(): HTMLElement {
    // Simulate a request.
    const pick = el("select", { attrs: { "aria-label": "Arrangement to request" } });
    for (const a of this.#app.state.arrangements) pick.append(el("option", { text: a.name, attrs: { value: a.id } }));
    if (!this.#choice || !this.#app.state.arrangements.some((a) => a.id === this.#choice)) this.#choice = this.#app.state.arrangements[0]?.id ?? "";
    pick.value = this.#choice;
    pick.addEventListener("change", () => (this.#choice = pick.value));
    const send = el("button", { class: "primary", text: "Send an arrange request", attrs: { type: "button" } });
    send.addEventListener("click", () => void this.#app.simulateRequest(pick.value));
    // Open a file.
    const file = el("input", { attrs: { type: "file", accept: ".json,.ndjson,.jsonl,.log,.txt,application/json,application/x-ndjson,text/plain", "aria-label": "Open a request, result or event log" } });
    file.hidden = true;
    const open = el("button", { text: "Open a file", attrs: { type: "button" } });
    open.addEventListener("click", () => file.click());
    file.addEventListener("change", () => {
      const f = file.files?.[0];
      file.value = "";
      if (f) void this.#app.openFile(f);
    });
    // Live.
    const live = el("button", { text: "Connect to a stream", attrs: { type: "button" } });
    live.addEventListener("click", () => this.#app.openLiveView());
    return el(
      "section",
      { class: "runs-ways", attrs: { "aria-label": "Ways in" } },
      el(
        "div",
        { class: "panel runs-way" },
        el("h3", { text: "Simulate a request" }),
        el("p", { class: "hint", text: "What a test pipeline sends: a graph to arrange. It runs here against a simulated test API, with made-up names." }),
        el("label", { class: "field" }, el("span", { text: "Graph" }), pick),
        el("div", { class: "buttons" }, send),
      ),
      el(
        "div",
        { class: "panel runs-way" },
        el("h3", { text: "Open a file" }),
        el("p", { class: "hint", text: "An arrange or destroy request (a blueprint, or a typed graph: contract version 1 to 3), a result, or an event log (NDJSON) from a runner." }),
        el("div", { class: "buttons" }, open, file),
      ),
      el(
        "div",
        { class: "panel runs-way" },
        el("h3", { text: "Live" }),
        el("p", { class: "hint", text: "Follow a runner or the C# worker as it works: server-sent events or a WebSocket, straight from your browser." }),
        el("div", { class: "buttons" }, live),
      ),
    );
  }

  #table(): HTMLElement {
    const metas = this.#app.state.metas;
    const box = el("section", { class: "panel runs-list", attrs: { "aria-label": "Received requests" } }, el("h3", { text: "Received" }));
    if (!metas.length) {
      box.append(el("p", { class: "hint", text: "Nothing received yet: send a request above." }));
      return box;
    }
    const simulated = this.#app.simulatedHistoryCount();
    if (simulated) {
      const remove = el("button", { class: "linklike", text: "Remove the simulated runs", attrs: { type: "button" } });
      remove.addEventListener("click", () => void this.#app.removeSimulatedHistory());
      box.append(el("p", { class: "hint runs-simulated" }, `${simulated === 1 ? "1 of these is a simulated pipeline run" : `${simulated} of these are simulated pipeline runs`}, made so there is something to look at (open the page with ?noseed to start without them). `, remove));
    }
    const now = this.#app.deps.current();
    const shown = this.#all ? metas : metas.slice(0, SHOWN);
    const heads = ["Action", "Run", "Source", "Status", "Started", "Duration", "Resources"].map((h) => el("th", { text: h, attrs: { scope: "col" } }));
    const table = el("table", { class: "table runs-requests" }, el("thead", {}, el("tr", {}, ...heads, el("th", { attrs: { scope: "col", "aria-label": "Actions" } }))));
    const body = el("tbody");
    for (const m of shown) body.append(this.#row(m, now?.playing === true && now.runId === m.id));
    table.append(body);
    box.append(el("div", { class: "arr-table-wrap" }, table));
    if (metas.length > SHOWN) {
      const more = el("button", { class: "linklike", text: this.#all ? "Show the newest only" : `Show all ${metas.length}`, attrs: { type: "button" } });
      more.addEventListener("click", () => {
        this.#all = !this.#all;
        this.render();
      });
      box.append(more);
    }
    return box;
  }

  #row(m: RunMeta, running: boolean): HTMLElement {
    const action = actionOf(m);
    const status = running ? "running" : runStatus(m);
    const open = el("button", { class: "linklike runs-open", text: m.name, attrs: { type: "button" } });
    open.addEventListener("click", () => void this.#app.openRunView(m.id, false));
    const when = new Date(m.createdAt);
    // A run that is still playing can be deleted once it has ended.
    const remove = running ? null : el("button", { class: "linklike runs-delete", text: "Delete", title: "Delete this run from this browser", attrs: { type: "button", "aria-label": `Delete ${m.name}` } });
    remove?.addEventListener("click", () => void this.#app.deleteRun(m.id));
    return el(
      "tr",
      { class: running ? "running" : undefined },
      el("td", {}, action ? badge(action === "destroy" ? "Destroy" : "Arrange", action === "destroy" ? "warning" : "info") : el("span", { class: "hint", text: "–" })),
      el("td", {}, open),
      el("td", { text: runSourceLabel(m) }),
      el("td", {}, badge(RUN_STATUS_LABELS[status], RUN_STATUS_TONES[status])),
      el("td", { text: when.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) }),
      el("td", { text: running ? "…" : seconds(m.summary.makespanMs) }),
      el("td", { class: "num", text: String(m.summary.resources) }),
      el("td", {}, remove),
    );
  }
}
