// Small DOM and formatting helpers. Text from logs and streams is untrusted: it only ever goes in via textContent.

type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string; title?: string; attrs?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.title) node.title = props.title;
  for (const [key, value] of Object.entries(props.attrs ?? {})) node.setAttribute(key, value);
  for (const child of children) if (child) node.append(child);
  return node;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} is missing from index.html`);
  return node as T;
}

export function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "–";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** A time as an offset from the start of the run: "+1.25 s". */
export function offset(ts: number | undefined, origin: number | null): string {
  if (ts === undefined || origin === null) return "–";
  return `+${duration(ts - origin)}`;
}

export function number(value: number): string {
  return value.toLocaleString("en-GB");
}

export const STATE_LABELS = {
  pending: "Pending",
  in_progress: "In progress",
  done: "Done",
  failed: "Failed",
  deleting: "Deleting",
  deleted: "Deleted",
} as const;
