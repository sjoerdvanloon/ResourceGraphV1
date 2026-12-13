// "Saved by a worker" on the Runs page: the runs a C# worker keeps in its database. The online worker's are read when
// someone signed in first sees this list; a worker at another address only when asked.
import { seconds } from "../../core/arrange/insights.ts";
import { RUN_STATUS_LABELS, RUN_STATUS_TONES } from "../../core/arrange/requests.ts";
import { DEFAULT_WORKER, destroyedLabel, eventsAddress, listAddress, parseWorkerRuns, workerAddress, type WorkerRun } from "../../core/arrange/worker.ts";
import { el } from "../dom.ts";
import type { Session } from "../session.ts";
import { badge } from "./arrangements-page.ts";

/** What was chosen last: an address, or ONLINE. */
const CHOICE_KEY = "resourcegraph.worker";
const ONLINE = "online";
const OTHER = "other";

export class WorkerRuns {
  /** Stays the same element, so the list survives when the page around it is drawn again. */
  readonly element = el("section", { class: "panel runs-list", attrs: { "aria-label": "Saved by a worker" } });
  readonly #open: (stream: string) => void;
  readonly #session: Session;
  readonly #which = el("select");
  readonly #address = el("input", { attrs: { type: "url", placeholder: DEFAULT_WORKER, spellcheck: "false" } });
  readonly #addressField = el("label", { class: "field" }, el("span", { text: "Worker address" }), this.#address);
  readonly #show = el("button", { text: "Show runs", attrs: { type: "submit" } });
  readonly #status = el("p", { class: "hint", attrs: { role: "status" } });
  readonly #list = el("div", { class: "arr-table-wrap" });

  constructor(open: (stream: string) => void, session: Session) {
    this.#open = open;
    this.#session = session;
    this.#which.append(el("option", { text: "This computer", attrs: { value: DEFAULT_WORKER } }), el("option", { text: "Another address", attrs: { value: OTHER } }));
    this.#choose(localStorage.getItem(CHOICE_KEY) ?? DEFAULT_WORKER);
    this.#which.addEventListener("change", () => this.#choose(this.#which.value));
    void session.ready.then(() => {
      if (!session.signIn) return;
      this.#which.prepend(el("option", { text: "Online worker", attrs: { value: ONLINE } }));
      const last = localStorage.getItem(CHOICE_KEY);
      if (last === ONLINE || (last === null && session.worker)) this.#choose(ONLINE);
      if (!session.worker) return;
      const seen = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        // Not over a choice or a list that is already there.
        if (this.#which.value === ONLINE && !this.#show.disabled && !this.#list.hasChildNodes()) void this.#load();
      });
      seen.observe(this.element);
    });
    const form = el("form", { class: "worker-form" }, el("label", { class: "field" }, el("span", { text: "Worker" }), this.#which), this.#addressField, this.#show);
    form.noValidate = true;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.#load();
    });
    this.element.append(
      el("h3", { text: "Saved by a worker" }),
      el("p", { class: "hint", text: "The C# worker keeps its runs in PostgreSQL. Open one to see it here as it happened, or live when it is still running." }),
      form,
      this.#status,
      this.#list,
    );
  }

  /** Selects a worker: one of the list's, or an address, which is then "Another address". */
  #choose(choice: string): void {
    const listed = [...this.#which.options].some((o) => o.value === choice);
    if (!listed && choice !== ONLINE) this.#address.value = choice;
    this.#which.value = listed ? choice : choice === ONLINE ? DEFAULT_WORKER : OTHER;
    this.#addressField.hidden = this.#which.value !== OTHER;
    this.#status.textContent = "";
    this.#list.replaceChildren();
  }

  async #load(): Promise<void> {
    const which = this.#which.value;
    const online = which === ONLINE;
    if (online && !this.#session.worker) {
      this.#status.textContent = "Sign in at the top of the page to see the online worker's runs.";
      return;
    }
    const worker = online ? this.#session.worker! : workerAddress(which === OTHER ? this.#address.value : which);
    if (!worker) {
      this.#status.textContent = `Type an address such as ${DEFAULT_WORKER}.`;
      return;
    }
    this.#show.disabled = true;
    this.#list.replaceChildren();
    this.#status.textContent = online ? "Loading… The online worker sleeps when nobody uses it; waking it takes about a minute." : "Loading…";
    try {
      const headers = await this.#session.headers(listAddress(worker));
      const answer = await fetch(listAddress(worker), { headers, signal: AbortSignal.timeout(online ? 90_000 : 15_000) });
      if (this.#which.value !== which) return;
      const runs = answer.ok ? parseWorkerRuns(await answer.json()) : null;
      if (!runs) {
        this.#status.textContent = `${worker} answered, but not with a list of runs.`;
        return;
      }
      localStorage.setItem(CHOICE_KEY, online ? ONLINE : worker);
      if (which === OTHER) this.#address.value = worker;
      this.#status.textContent = runs.length ? "" : "This worker has no runs yet.";
      this.#list.replaceChildren(...(runs.length ? [this.#table(worker, runs)] : []));
    } catch (error) {
      if (this.#which.value !== which) return;
      if (online) {
        this.#status.textContent = error instanceof TypeError || (error as Error).name === "TimeoutError" ? "The online worker does not answer. Try again in a minute." : (error as Error).message;
        return;
      }
      // The browser does not say why: not running, or the site may not reach it.
      this.#status.textContent = `No answer from ${worker}. Is the worker running, and may this site reach your computer? Your browser may ask for that.`;
    } finally {
      this.#show.disabled = false;
    }
  }

  /** How the run ended and, when a later run destroyed it, that, with a way to open that run. */
  #statusOf(worker: string, r: WorkerRun): HTMLElement[] {
    const ended = r.status === "queued" ? badge("Waiting", "muted") : badge(RUN_STATUS_LABELS[r.status], RUN_STATUS_TONES[r.status]);
    const label = destroyedLabel(r);
    const by = r.destroyedBy;
    if (!label || !by) return [ended];
    const link = el("button", { class: "linklike", text: "Show the destroy", title: `Open the run that destroyed "${r.name}"`, attrs: { type: "button" } });
    link.addEventListener("click", () => this.#open(eventsAddress(worker, by)));
    // "Ready" would say it can be used; a failure is still worth seeing.
    return [...(r.status === "ready" ? [] : [ended]), badge(label, r.stillThere ? "warning" : "muted"), link];
  }

  #table(worker: string, runs: WorkerRun[]): HTMLElement {
    const head = el("tr", {}, ...["Action", "Run", "Environment", "Status", "Received", "Duration", "Resources"].map((h) => el("th", { text: h, attrs: { scope: "col" } })));
    const rows = runs.map((r) => {
      const open = el("button", { class: "linklike runs-open", text: r.name, attrs: { type: "button" } });
      open.addEventListener("click", () => this.#open(eventsAddress(worker, r.id)));
      return el(
        "tr",
        {},
        el("td", {}, badge(r.action === "destroy" ? "Destroy" : "Arrange", r.action === "destroy" ? "warning" : "info")),
        el("td", {}, open),
        el("td", { text: r.environment }),
        el("td", {}, el("div", { class: "worker-status" }, ...this.#statusOf(worker, r))),
        el("td", { text: new Date(r.createdAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) }),
        el("td", { text: r.durationMs === undefined ? "…" : seconds(r.durationMs) }),
        el("td", { class: "num", text: String(r.resources) }),
      );
    });
    return el("table", { class: "table runs-requests" }, el("thead", {}, head), el("tbody", {}, ...rows));
  }
}
