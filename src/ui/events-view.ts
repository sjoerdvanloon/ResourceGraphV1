// The Events view: every event of the run in order, as a table. It follows the store's log, so it fills in live and
// stops at Playback's position. Only the rows in view are in the page, so runs with many thousands of events scroll
// smoothly. A row opens its resource in Details; its {} button shows the event's JSON as the run holds it (checked and
// normalised by parseEvent, so unknown fields are gone).
import type { SjToggleGroup } from "@sjoerdvanloon/ui";
import { EventList, type EventRow } from "../core/event-list.ts";
import type { EventName } from "../core/events.ts";
import type { GraphStore } from "../core/store.ts";
import { el, number, offset } from "./dom.ts";

const ROW = 26;
/** Rows drawn above and below the ones in view. */
const OVERSCAN = 8;
/** The {} button comes second, so it stays in view when the table is wider than the page. */
const COLUMNS = ["#", "", "Time", "Event", "Call", "Resource", "Step", "Label", "Action", "Parent / via", "State", "Error"];
const JSON_CELL = 1;
const TYPE_CELL = 3;

export interface EventsViewOptions {
  onSelect(resourceId: string | null): void;
}

export class EventsView {
  readonly element: HTMLElement;
  #store: GraphStore;
  #options: EventsViewOptions;
  #list = new EventList();
  #filter: SjToggleGroup;
  #count: HTMLElement;
  #scroll: HTMLElement;
  #inner: HTMLElement;
  #rows: HTMLElement;
  #latest: HTMLButtonElement;
  #json: HTMLElement;
  #empty: HTMLElement;
  /** Keep the newest row in view; off once the person scrolls up. */
  #follow = true;
  #selected: string | null = null;
  /** The row whose JSON is open, and its event, so another run closes it. */
  #open: { index: number; event: object } | null = null;
  /** The row chosen last (a click or the keyboard), and its event, so another run forgets it. */
  #active = -1;
  #activeEvent: object | null = null;
  #optionsKey = "";
  #optionsAt = 0;
  #filterTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(container: HTMLElement, tools: { filter: SjToggleGroup; count: HTMLElement }, store: GraphStore, options: EventsViewOptions) {
    this.element = container;
    this.#store = store;
    this.#options = options;
    this.#filter = tools.filter;
    this.#count = tools.count;
    this.#filter.label = "Event types (none chosen shows all)";
    this.#filter.multiple = true;
    this.#filter.allowEmpty = true;
    this.#filter.addEventListener("selection-change", (event) => {
      this.#list.setTypes(event.detail.value.map(typeOf));
      this.#render();
    });

    const head = el("div", { class: "events-row events-head", attrs: { role: "row" } }, ...COLUMNS.map((text) => el("span", { text, attrs: { role: "columnheader" } })));
    this.#rows = el("div", { class: "events-rows", attrs: { role: "rowgroup" } });
    this.#inner = el("div", { class: "events-inner" }, head, this.#rows);
    this.#scroll = el("div", { class: "events-scroll", attrs: { role: "table", "aria-label": "Events of the run, in order" } }, this.#inner);
    this.#empty = el("p", { class: "hint events-empty", text: "No events yet: open a run, play it or connect to a stream." });
    this.#latest = el("button", { class: "small events-latest", text: "Back to the latest event", attrs: { type: "button" } });
    this.#latest.hidden = true;
    this.#json = el("div", { class: "events-json", attrs: { "aria-live": "polite" } });
    this.#json.hidden = true;
    container.append(this.#scroll, this.#empty, this.#latest, this.#json);

    this.#scroll.addEventListener(
      "scroll",
      () => {
        this.#follow = this.#atBottom();
        this.#draw();
      },
      { passive: true },
    );
    new ResizeObserver(() => this.#render()).observe(this.#scroll);
    this.#latest.addEventListener("click", () => {
      this.#follow = true;
      this.#render();
    });
    // From the keyboard: arrows move through the rows, Enter opens the row's resource, J its JSON.
    this.#scroll.tabIndex = 0;
    this.#scroll.addEventListener("keydown", (event) => {
      const list = this.#list;
      const shown = list.shownCount;
      if (!shown) return;
      const at = list.positionOf(this.#active);
      let to = at;
      if (event.key === "ArrowDown") to = at < 0 ? 0 : Math.min(shown - 1, at + 1);
      else if (event.key === "ArrowUp") to = at < 0 ? shown - 1 : Math.max(0, at - 1);
      else if (event.key === "Home") to = 0;
      else if (event.key === "End") to = shown - 1;
      else if (event.key === "Enter" && at >= 0) this.#choose(this.#active);
      else if (event.key.toLowerCase() === "j" && at >= 0) this.#toggleJson(this.#active);
      else return;
      event.preventDefault();
      if (to === at) return;
      this.#setActive(list.shownAt(to).index);
      this.#follow = false;
      const s = this.#scroll;
      const top = ROW + to * ROW;
      if (top < s.scrollTop + ROW) s.scrollTop = top - ROW;
      else if (top + ROW > s.scrollTop + s.clientHeight) s.scrollTop = top + ROW - s.clientHeight;
      this.#draw();
    });
    this.#rows.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const row = target.closest<HTMLElement>(".events-row");
      if (!row) return;
      const index = Number(row.dataset.index);
      if (target.closest(".events-json-button")) this.#toggleJson(index);
      else this.#choose(index);
    });
  }

  /** Follows the store's log; `force` redraws even when it did not change (the view was just shown). */
  update(force = false): void {
    const changed = this.#list.sync(this.#store.log);
    if (changed || force) this.#render(force);
  }

  select(resourceId: string | null): void {
    this.#selected = resourceId;
    this.#draw();
  }

  #choose(index: number): void {
    const row = this.#list.rows[index];
    if (!row) return;
    this.#setActive(index);
    if (row.resources.length) this.#options.onSelect(row.resources[0]);
    else this.#draw();
    if (this.#open) this.#showJson(index);
  }

  #setActive(index: number): void {
    this.#active = index;
    this.#activeEvent = this.#list.rows[index]?.event ?? null;
  }

  #toggleJson(index: number): void {
    if (this.#open?.index === index) {
      this.#open = null;
      this.#json.hidden = true;
      this.#draw();
      return;
    }
    this.#showJson(index);
  }

  #showJson(index: number): void {
    const row = this.#list.rows[index];
    if (!row) return;
    this.#setActive(index);
    this.#open = { index, event: row.event };
    const close = el("button", { class: "small", text: "Close", attrs: { type: "button" } });
    close.addEventListener("click", () => this.#toggleJson(index));
    this.#json.replaceChildren(
      el("div", { class: "events-json-head" }, el("strong", { text: `Event ${number(index + 1)} · ${row.type}` }), close),
      el("pre", { text: JSON.stringify(row.event, null, 2) }),
    );
    this.#json.hidden = false;
    this.#draw();
  }

  #atBottom(): boolean {
    const s = this.#scroll;
    return s.scrollTop + s.clientHeight >= s.scrollHeight - ROW;
  }

  #render(force = false): void {
    const list = this.#list;
    // An open JSON of a row that is gone (another run, or Playback went back before it) closes.
    if (this.#open && (list.rows[this.#open.index]?.event !== this.#open.event || this.#open.index >= list.visible)) {
      this.#open = null;
      this.#json.hidden = true;
    }
    if (this.#active >= 0 && (this.#active >= list.visible || list.rows[this.#active]?.event !== this.#activeEvent)) this.#setActive(-1);
    this.#updateFilter(force);
    const shown = list.shownCount;
    this.#count.textContent =
      list.visible === 0 ? "" : shown === list.visible ? `${number(shown)} event${shown === 1 ? "" : "s"}` : `${number(shown)} of ${number(list.visible)} events`;
    this.#empty.hidden = list.visible > 0;
    this.#inner.style.height = `${ROW + shown * ROW}px`;
    if (this.#follow) this.#scroll.scrollTop = this.#scroll.scrollHeight;
    this.#draw();
  }

  /** The type chips, with how many events of each type there are so far; at most twice a second while a run goes on. */
  #updateFilter(force: boolean): void {
    const now = performance.now();
    const wait = 500 - (now - this.#optionsAt);
    if (!force && wait > 0) {
      // The last change of a burst still gets its counts.
      if (this.#filterTimer === undefined)
        this.#filterTimer = setTimeout(() => {
          this.#filterTimer = undefined;
          this.#updateFilter(true);
        }, wait);
      return;
    }
    this.#optionsAt = now;
    const counts = this.#list.counts();
    const chosen = this.#list.types;
    // A chosen type stays a chip while Playback is before its first event.
    for (const type of chosen) if (!counts.some((c) => c.type === type)) counts.push({ type, count: 0 });
    const options = counts.map(({ type, count }) => ({ value: keyOf(type), label: type, count }));
    const key = JSON.stringify(options);
    if (key === this.#optionsKey) return;
    this.#optionsKey = key;
    this.#filter.options = options;
    this.#filter.value = [...chosen].map(keyOf);
    this.#filter.hidden = options.length === 0;
  }

  /** Puts the rows in view in the page, reusing the elements already there. */
  #draw(): void {
    const list = this.#list;
    const shown = list.shownCount;
    const s = this.#scroll;
    const first = Math.max(0, Math.floor(s.scrollTop / ROW) - OVERSCAN);
    const last = Math.min(shown, Math.ceil((s.scrollTop + s.clientHeight) / ROW) + OVERSCAN);
    const want = Math.max(0, last - first);
    const nodes = this.#rows.children;
    while (nodes.length > want) nodes[nodes.length - 1].remove();
    while (nodes.length < want) this.#rows.append(makeRow());
    const origin = this.#store.stats.firstTs;
    const current = list.visible - 1;
    for (let i = 0; i < want; i++) {
      const row = list.shownAt(first + i);
      fillRow(nodes[i] as HTMLElement, row, first + i, origin, {
        current: row.index === current,
        active: row.index === this.#active,
        open: row.index === this.#open?.index,
        selected: this.#selected !== null && row.resources.includes(this.#selected),
      });
    }
    this.#latest.hidden = this.#follow || shown === 0 || this.#atBottom();
  }
}

/** Toggle-group values must be plain words: "call.started" becomes "call-started". */
function keyOf(type: EventName): string {
  return type.replace(".", "-");
}

function typeOf(key: string): EventName {
  return key.replace("-", ".") as EventName;
}

function makeRow(): HTMLElement {
  const row = el("div", { class: "events-row", attrs: { role: "row" } });
  for (let i = 0; i < COLUMNS.length; i++)
    row.append(
      i === JSON_CELL
        ? el("span", { attrs: { role: "cell" } }, el("button", { class: "events-json-button", text: "{}", title: "Show the JSON", attrs: { type: "button", "aria-label": "Show the JSON" } }))
        : el("span", { attrs: { role: "cell" } }),
    );
  return row;
}

/** What the color of a row's event type says: how a call went, or that it deletes. */
function tone(row: EventRow): string {
  switch (row.type) {
    case "call.failed":
      return "failed";
    case "call.retried":
      return "pending";
    case "call.succeeded":
      return row.action === "delete" ? "deleted" : "done";
    case "call.started":
      return row.action === "delete" ? "deleting" : "in_progress";
    case "step.ended":
      return row.error ? "failed" : "";
    default:
      return "";
  }
}

function fillRow(node: HTMLElement, row: EventRow, position: number, origin: number | null, flags: { current: boolean; active: boolean; open: boolean; selected: boolean }): void {
  node.dataset.index = String(row.index);
  node.style.top = `${ROW + position * ROW}px`;
  node.classList.toggle("current", flags.current);
  node.classList.toggle("active", flags.active);
  node.classList.toggle("open", flags.open);
  node.classList.toggle("selected", flags.selected);
  node.classList.toggle("linked", row.resources.length > 0);
  if (flags.current) node.setAttribute("aria-current", "true");
  else node.removeAttribute("aria-current");
  const cells = node.children;
  // A batch call: its first resource and how many more.
  const batch = row.type.startsWith("call.") && row.resources.length > 1;
  const resource = batch ? `${row.resource} +${row.resources.length - 1}` : row.resource;
  const values = [String(row.index + 1), undefined, offset(row.event.ts, origin), row.type, row.call, resource, row.step, row.label, row.action, row.link, row.state, row.error];
  for (let i = 0; i < values.length; i++) {
    if (i === JSON_CELL) continue;
    const cell = cells[i] as HTMLElement;
    const text = values[i] ?? "";
    if (cell.textContent !== text) {
      cell.textContent = text;
      cell.title = text;
    }
  }
  const type = cells[TYPE_CELL] as HTMLElement;
  type.className = `events-type tone-${tone(row) || "plain"}`;
  (cells[JSON_CELL].firstElementChild as HTMLElement).setAttribute("aria-expanded", String(flags.open));
}
