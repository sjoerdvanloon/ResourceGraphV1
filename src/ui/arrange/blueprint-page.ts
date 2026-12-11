// Blueprint: the editable tree of one arrangement (add, remove, indent, move, insert a block), the selected item's
// properties with the reuse chips and what they mean, the expected time from history, "In a test" in TypeScript and
// C#, and Arrange now.
import type { SjSwitch, SjToggleGroup } from "@sjoerdvanloon/ui";
import {
  CASE_KINDS,
  CLEANUPS,
  codeSample,
  IF_EXISTS,
  IF_EXISTS_LABELS,
  renderName,
  resolve,
  REUSE_LABELS,
  REUSE_SCOPES,
  type Arrangement,
  type BlueprintNode,
  type Resolved,
  type ResolvedNode,
  type Reuse,
} from "../../core/arrange/blueprint.ts";
import { addNode, allIds, indentNode, moveNode, outdentNode, removeNode, treeRows, updateNode, usersOf, type TreeRow } from "../../core/arrange/edit.ts";
import { estimate, type Estimate } from "../../core/arrange/estimate.ts";
import { seconds } from "../../core/arrange/insights.ts";
import { newId } from "../../core/arrange/store.ts";
import { el } from "../dom.ts";
import type { ArrangeApp } from "./app.ts";

const OPEN_KEY = "resourcegraph.arrange.open";

const REUSE_NOTES: Record<Reuse, (tests: number) => string> = {
  test: (tests) => `Fresh for every test: safest, slowest. ${tests} tests × this.`,
  suite: (tests) => `Made once for the suite and shared by its ${tests} tests. Tests must not change it.`,
  pipeline: () => "Made once per pipeline and shared by every suite that uses it.",
};

function toggle(label: string, options: { value: string; label: string }[], value: string, onChange: (v: string) => void): SjToggleGroup {
  const g = el("sj-toggle-group") as unknown as SjToggleGroup;
  g.setAttribute("shape", "pill");
  g.label = label;
  g.options = options;
  g.value = [value];
  g.addEventListener("selection-change", (event) => {
    const v = event.detail.value[0] as string | undefined;
    if (v && v !== value) onChange(v);
    else g.value = [value];
  });
  return g;
}

function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  return el("label", { class: "field" }, el("span", { text: label }), control, hint ? el("small", { class: "hint", text: hint }) : null);
}

export class BlueprintPage {
  readonly #root: HTMLElement;
  readonly #app: ArrangeApp;
  #arrangementId: string | undefined;
  #selected: string | undefined;
  #lang: "ts" | "cs" = "ts";
  #deleteArmed = false;

  constructor(root: HTMLElement, app: ArrangeApp) {
    this.#root = root;
    this.#app = app;
  }

  open(id: string, node?: string): void {
    this.#arrangementId = id;
    localStorage.setItem(OPEN_KEY, id);
    this.#selected = node;
    this.#deleteArmed = false;
  }

  get arrangement(): Arrangement | undefined {
    const list = this.#app.state.arrangements;
    const id = this.#arrangementId ?? localStorage.getItem(OPEN_KEY) ?? undefined;
    return list.find((a) => a.id === id) ?? list[0];
  }

  render(): void {
    const arrangement = this.arrangement;
    if (!arrangement) {
      this.#root.replaceChildren(el("p", { class: "hint", text: "No arrangements yet: make one on the Arrangements page." }));
      return;
    }
    this.#arrangementId = arrangement.id;
    const { blocks } = this.#app.state;
    const resolved = resolve(arrangement, blocks);
    const rows = treeRows(arrangement, blocks);
    if (!rows.some((r) => r.node.id === this.#selected)) this.#selected = rows[0]?.node.id;
    const history = this.#app.latestEvents(arrangement.id);
    const est = resolved.errors.length ? undefined : estimate(arrangement, blocks, history);
    const scroll = window.scrollY;
    this.#root.replaceChildren(this.#head(arrangement, resolved, est, !!history), this.#errors(resolved), el("div", { class: "bp-body" }, this.#tree(arrangement, rows, resolved, est), this.#props(arrangement, rows, resolved, est)));
    window.scrollTo({ top: scroll });
  }

  #head(a: Arrangement, resolved: Resolved, est: Estimate | undefined, fromHistory: boolean): HTMLElement {
    const pick = el("select", { attrs: { "aria-label": "Arrangement" } });
    for (const x of [...this.#app.state.arrangements].sort((p, q) => p.suite.localeCompare(q.suite) || p.name.localeCompare(q.name)))
      pick.append(el("option", { text: `${x.suite} · ${x.name}`, attrs: { value: x.id } }));
    pick.value = a.id;
    pick.addEventListener("change", () => {
      this.open(pick.value);
      this.#app.show("blueprint");
    });
    const arrange = el("button", { class: "primary", text: "Arrange now", attrs: { type: "button" } });
    arrange.disabled = resolved.errors.length > 0;
    arrange.addEventListener("click", () => {
      arrange.disabled = true;
      arrange.textContent = "Arranging…";
      void this.#app.arrangeNow(a).finally(() => {
        arrange.disabled = false;
        arrange.textContent = "Arrange now";
      });
    });
    const pipeline = el("button", { text: "New pipeline", title: "Start with an empty test environment, as a new pipeline would", attrs: { type: "button" } });
    pipeline.addEventListener("click", () => {
      this.#app.newPipeline();
      this.render();
    });
    const del = el("button", { class: "danger-ish", text: this.#deleteArmed ? "Click again to delete" : "Delete arrangement", attrs: { type: "button" } });
    del.addEventListener("click", () => {
      if (!this.#deleteArmed) {
        this.#deleteArmed = true;
        this.render();
        return;
      }
      void this.#app.deleteArrangement(a.id).then(() => this.#app.show("arrangements"));
    });
    const name = el("input", { class: "bp-name", attrs: { "aria-label": "Name of the arrangement", maxlength: "120" } });
    name.value = a.name;
    name.addEventListener("change", () => {
      const v = name.value.trim();
      if (v && v !== a.name) void this.#save(a, () => void (a.name = v), `renamed to ${v}`);
    });
    const suite = el("input", { attrs: { "aria-label": "Suite", maxlength: "60" } });
    suite.value = a.suite;
    suite.addEventListener("change", () => {
      const v = suite.value.trim();
      if (v && v !== a.suite) void this.#save(a, () => void (a.suite = v), `moved to ${v}`);
    });
    const tests = el("input", { attrs: { "aria-label": "Tests that use it", type: "number", min: "0", max: "10000" } });
    tests.value = String(a.tests);
    tests.addEventListener("change", () => {
      const v = Math.max(0, Math.floor(Number(tests.value) || 0));
      if (v !== a.tests) void this.#save(a, () => void (a.tests = v), `${v} tests`);
    });
    const summary = est
      ? `${est.resources} resources · ${est.waves} wave${est.waves === 1 ? "" : "s"} · about ${seconds(est.totalMs)}`
      : `${resolved.errors.length} problem${resolved.errors.length === 1 ? "" : "s"} to fix before it can be arranged`;
    return el(
      "div",
      { class: "bp-head" },
      el("div", { class: "bp-pick" }, el("label", { class: "field inline" }, el("span", { text: "Arrangement" }), pick)),
      el(
        "div",
        { class: "bp-title" },
        name,
        el("p", { class: "hint bp-meta" }, el("span", { text: "Suite " }), suite, el("span", { text: " · used by " }), tests, el("span", { text: " tests · revision " + a.revision })),
        el("p", { class: "bp-estimate" }, el("strong", { text: summary }), est ? el("span", { class: "hint", text: fromHistory ? " · from the last run's call times" : " · from typical call times (not arranged yet)" }) : null),
        el("p", { class: "hint", text: this.#app.environmentLine(a.suite) }),
      ),
      el("div", { class: "bp-actions" }, arrange, pipeline, del),
    );
  }

  #errors(resolved: Resolved): HTMLElement {
    const box = el("div", { class: "bp-errors", attrs: { role: "alert" } });
    if (resolved.errors.length) box.append(el("strong", { text: "This blueprint cannot be arranged yet:" }), el("ul", {}, ...resolved.errors.map((e) => el("li", { text: e }))));
    return box;
  }

  #tree(a: Arrangement, rows: TreeRow[], resolved: Resolved, est: Estimate | undefined): HTMLElement {
    const selectedRow = rows.find((r) => r.node.id === this.#selected);
    const own = selectedRow && !selectedRow.block;
    const button = (text: string, title: string, enabled: boolean, run: () => boolean | void, note: string) => {
      const b = el("button", { class: "small", text, title, attrs: { type: "button" } });
      b.disabled = !enabled;
      b.addEventListener("click", () => void this.#save(a, run, note));
      return b;
    };
    const ids = () => allIds(a, this.#app.state.blocks);
    const make = (): BlueprintNode => ({ id: newId("item", ids()), label: "New item", kind: "User", reuse: "test" });
    const add = button("Add item", "Add an item at the top level", true, () => {
      const n = make();
      addNode(a.nodes, n);
      this.#selected = n.id;
    }, "item added");
    const addInside = button("Add inside", "Add an item that needs the selected one", !!own, () => {
      const n = make();
      addNode(a.nodes, n, this.#selected);
      this.#selected = n.id;
    }, "item added");
    const indent = button("Indent", "Make it need the item above it", !!own, () => indentNode(a.nodes, this.#selected!), "moved");
    const outdent = button("Outdent", "Move it out of the item it is under", !!own, () => outdentNode(a.nodes, this.#selected!), "moved");
    const up = button("Up", "Move up", !!own, () => moveNode(a.nodes, this.#selected!, -1), "moved");
    const down = button("Down", "Move down", !!own, () => moveNode(a.nodes, this.#selected!, 1), "moved");
    const remove = button("Remove", "Remove the selected item and what is indented under it", !!own, () => {
      const removed = removeNode(a.nodes, this.#selected!);
      this.#selected = undefined;
      return !!removed;
    }, `${selectedRow?.node.label ?? "item"} removed`);

    const blockPick = el("select", { attrs: { "aria-label": "Block to insert" } });
    for (const b of this.#app.state.blocks) blockPick.append(el("option", { text: b.name, attrs: { value: b.id } }));
    const insert = el("button", { class: "small", text: "Insert block", attrs: { type: "button" } });
    insert.addEventListener("click", () => {
      const block = this.#app.state.blocks.find((b) => b.id === blockPick.value);
      if (!block) return;
      const taken = ids();
      const id = taken.includes(block.node.id) ? newId(block.node.id, taken) : block.node.id;
      void this.#save(
        a,
        () => {
          addNode(a.nodes, { id, label: block.name, block: block.id }, own && !selectedRow?.ref ? this.#selected : undefined);
          this.#selected = id;
        },
        `${block.name} added`,
      );
    });

    const list = el("ul", { class: "bp-tree-list", attrs: { role: "tree", "aria-label": "Blueprint" } });
    for (const row of rows) {
      const n = resolved.byId.get(row.node.id);
      const fromBlock = !!(row.ref || row.block);
      const item = el(
        "button",
        { class: `bp-row${row.node.id === this.#selected ? " selected" : ""}`, attrs: { type: "button", role: "treeitem", "aria-selected": String(row.node.id === this.#selected), "aria-level": String(row.depth + 1) } },
        el("span", { class: "bp-indent", attrs: { style: `width:${row.depth * 18}px` } }),
        fromBlock ? el("span", { class: "block-mark", text: "B", title: `From the block ${(row.ref ?? row.block)!.name}` }) : el("span", { class: "bp-dot" }),
        el("span", { class: "bp-label" }, el("strong", { text: row.node.label }), n?.note ? el("span", { class: "hint", text: ` ${n.note}` }) : null),
        el("span", { class: "bp-count", text: n?.kind ? `${n.kind}${n.count > 1 ? ` ×${n.count}` : ""}` : "group" }),
        n?.kind ? el("span", { class: `bp-reuse reuse-${n.reuse}`, text: REUSE_LABELS[n.reuse] }) : el("span"),
        el("span", { class: "bp-time", text: n?.kind && est?.nodes.get(n.id)?.spanMs ? seconds(est.nodes.get(n.id)!.spanMs) : "" }),
      );
      item.addEventListener("click", () => {
        this.#selected = row.node.id;
        this.render();
        // On a phone the properties are below the tree: bring them into view.
        if (window.matchMedia("(max-width: 760px)").matches) this.#root.querySelector(".bp-props")?.scrollIntoView({ block: "start" });
      });
      list.append(el("li", {}, item));
    }

    return el(
      "section",
      { class: "panel bp-tree", attrs: { "aria-label": "Blueprint tree" } },
      el("div", { class: "bp-toolbar" }, add, addInside, indent, outdent, up, down, remove),
      el("div", { class: "bp-toolbar" }, blockPick, insert),
      list,
      el("p", { class: "hint", text: "Indented items need the item above them. Blocks (B) come from the library. Times are each step's part of the run." }),
    );
  }

  #props(a: Arrangement, rows: TreeRow[], resolved: Resolved, est: Estimate | undefined): HTMLElement {
    const row = rows.find((r) => r.node.id === this.#selected);
    const panel = el("aside", { class: "panel bp-props", attrs: { "aria-label": "Properties" } });
    if (!row) {
      panel.append(el("p", { class: "hint", text: "Choose an item, or add one." }));
      return panel;
    }
    const raw = row.node;
    const n: ResolvedNode | undefined = resolved.byId.get(raw.id);
    const block = row.block;
    const users = block ? usersOf(block.id, this.#app.state.arrangements) : [];
    const change = (patch: Partial<BlueprintNode>, note: string) => {
      if (block) void this.#saveBlock(block.id, () => updateNode(raw, patch), `${raw.label}: ${note}`);
      else void this.#save(a, () => updateNode(raw, patch), `${raw.label}: ${note}`);
    };

    panel.append(el("h2", { text: raw.label }));
    if (block) panel.append(el("p", { class: "bp-note warn", text: `Part of the block "${block.name}": a change here changes ${users.length} arrangement${users.length === 1 ? "" : "s"}.` }));
    else if (row.ref) panel.append(el("p", { class: "bp-note", text: `Uses the block "${row.ref.name}". What you set here applies to this arrangement only.` }));

    const ne = n && est?.nodes.get(n.id);
    if (n?.kind && ne)
      panel.append(
        el(
          "p",
          { class: "bp-expected" },
          el("span", { class: "hint", text: "Expected " }),
          el("strong", { text: seconds(ne.spanMs) }),
          el("span", { class: "hint", text: ` · ${ne.calls} call${ne.calls === 1 ? "" : "s"}, p95 ${seconds(ne.p95Ms)}${est?.slowest === n.id ? " · ends last, the run waits for it" : ""}${ne.fromHistory ? "" : " · typical time, no history yet"}` }),
        ),
      );

    const label = el("input", { attrs: { maxlength: "120" } });
    label.value = raw.label;
    label.addEventListener("change", () => label.value.trim() && change({ label: label.value.trim() }, "renamed"));
    panel.append(field("Label", label));

    const kind = el("select");
    kind.append(el("option", { text: "None: only groups items", attrs: { value: "" } }));
    for (const k of CASE_KINDS) kind.append(el("option", { text: `${k.kind} (${k.operation})`, attrs: { value: k.kind } }));
    kind.value = n?.kind ?? "";
    kind.addEventListener("change", () => change({ kind: kind.value || undefined }, `kind ${kind.value || "none"}`));
    panel.append(field("Kind", kind));
    if (!n?.kind) {
      panel.append(el("p", { class: "hint", text: "A grouping item makes nothing itself; what is indented under it does not need it." }));
      return panel;
    }

    const count = el("input", { attrs: { type: "number", min: "0", max: "10000" } });
    count.value = String(n.count);
    count.addEventListener("change", () => change({ count: Math.max(0, Math.floor(Number(count.value) || 0)) }, `×${count.value}`));
    const pattern = el("input", { attrs: { maxlength: "120", placeholder: n.pattern } });
    pattern.value = raw.pattern ?? (row.ref ? "" : n.pattern);
    pattern.addEventListener("change", () => change({ pattern: pattern.value.trim() || undefined }, `names ${pattern.value.trim()}`));
    const example = n.count > 1 ? `${renderName(n.pattern, 0, "LR-001")}, ${renderName(n.pattern, 1, "LR-002")} … ${renderName(n.pattern, n.count - 1, "LR-…")}` : renderName(n.pattern, 0, "LR-001");
    panel.append(el("div", { class: "bp-pair" }, field("How many", count), field("Name pattern", pattern, `{n} 1, {nn} 01, {nnn} 001, {parent} the item it belongs to. Gives: ${example}`)));

    panel.append(
      el(
        "div",
        { class: "field" },
        el("span", { text: "Make it once" }),
        toggle("Make it once", REUSE_SCOPES.map((r) => ({ value: r, label: REUSE_LABELS[r] })), n.reuse, (v) => change({ reuse: v as Reuse }, REUSE_LABELS[v as Reuse].toLowerCase())),
        el("small", { class: "hint", text: REUSE_NOTES[n.reuse](a.tests) }),
      ),
    );
    const already = toggle("Already there", IF_EXISTS.map((v) => ({ value: v, label: IF_EXISTS_LABELS[v] })), n.ifExists, (v) => change({ ifExists: v as BlueprintNode["ifExists"] }, `if it exists: ${v}`));
    const after = toggle("After the tests", CLEANUPS.map((v) => ({ value: v, label: v })), n.cleanup, (v) => change({ cleanup: v as BlueprintNode["cleanup"] }, `after the tests: ${v}`));
    panel.append(el("div", { class: "bp-line" }, el("span", { class: "hint", text: "Already there:" }), already), el("div", { class: "bp-line" }, el("span", { class: "hint", text: "After the tests:" }), after));
    if (n.reuse === "test") panel.append(el("p", { class: "hint", text: "Per test it is always made new; \"already there\" matters for shared items." }));

    // Needs: the item it is indented under always; others can be ticked.
    const needs = el("fieldset", { class: "bp-needs" }, el("legend", { text: "Needs" }));
    const others = resolved.nodes.filter((x) => x.kind && x.id !== n.id);
    if (n.parent && resolved.byId.get(n.parent)?.kind) needs.append(el("p", { class: "hint", text: `${resolved.byId.get(n.parent)!.label} (it is indented under it)` }));
    for (const o of others) {
      if (o.id === n.parent) continue;
      const box = el("input", { attrs: { type: "checkbox" } });
      box.checked = (raw.dependsOn ?? (row.ref ? n.needs : [])).includes(o.id);
      box.addEventListener("change", () => {
        const current = new Set(raw.dependsOn ?? n.needs.filter((d) => d !== n.parent));
        if (box.checked) current.add(o.id);
        else current.delete(o.id);
        change({ dependsOn: [...current] }, box.checked ? `needs ${o.label}` : `no longer needs ${o.label}`);
      });
      needs.append(el("label", { class: "check" }, box, el("span", { text: o.label })));
    }
    panel.append(needs);

    const handle = el("input", { attrs: { maxlength: "120", placeholder: n.handle } });
    handle.value = raw.handle ?? "";
    handle.addEventListener("change", () => change({ handle: handle.value.trim() || undefined }, `handle ${handle.value.trim()}`));
    const batch = el("input", { attrs: { type: "number", min: "1", max: "1000" } });
    batch.value = String(n.batch);
    batch.addEventListener("change", () => change({ batch: Math.max(1, Math.floor(Number(batch.value) || 1)) }, `batch ${batch.value}`));
    panel.append(el("div", { class: "bp-pair" }, field("Handle for the tests", handle, `env.${n.handle}`), field("Per call", batch, "Items made in one call, when the API can")));
    const each = el("sj-switch", { text: "Start each item as soon as its own item exists" }) as unknown as SjSwitch;
    each.checked = n.startEach;
    each.addEventListener("switch-change", () => change({ startEach: each.checked || undefined }, each.checked ? "starts per item" : "starts per wave"));
    panel.append(each as unknown as HTMLElement);

    // In a test.
    const code = el("pre", { class: "bp-code" }, el("code", { text: codeSample(a, n, this.#lang) }));
    const lang = toggle("Language", [{ value: "ts", label: "TypeScript" }, { value: "cs", label: "C#" }], this.#lang, (v) => {
      this.#lang = v as "ts" | "cs";
      this.render();
    });
    panel.append(el("h3", { text: "In a test" }), lang, code);
    return panel;
  }

  async #save(a: Arrangement, run: () => boolean | void, note: string): Promise<void> {
    if (run() === false) return;
    this.#deleteArmed = false;
    await this.#app.changeArrangement(a, note);
    this.render();
  }

  async #saveBlock(blockId: string, run: () => void, note: string): Promise<void> {
    run();
    await this.#app.changeBlock(blockId, note);
    this.render();
  }
}
