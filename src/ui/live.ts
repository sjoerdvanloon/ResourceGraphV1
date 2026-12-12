// A live stream straight from the browser: a WebSocket (ws://, wss://) or server-sent events (http://, https://).
import type { GraphEvent } from "../core/events.ts";
import { parseLiveMessage, type LineError } from "../core/ndjson.ts";

export type LiveStatus = "connecting" | "open" | "closed" | "error";

export interface LiveHandlers {
  events(events: GraphEvent[]): void;
  errors(errors: LineError[]): void;
  status(status: LiveStatus, detail: string): void;
}

export function streamKind(url: string): "websocket" | "sse" | null {
  try {
    const u = new URL(url);
    if (u.protocol === "ws:" || u.protocol === "wss:") return "websocket";
    if (u.protocol === "http:" || u.protocol === "https:") return "sse";
  } catch {
    return null;
  }
  return null;
}

export class LiveConnection {
  #ws: WebSocket | null = null;
  #sse: EventSource | null = null;
  #handlers: LiveHandlers;
  received = 0;

  constructor(handlers: LiveHandlers) {
    this.#handlers = handlers;
  }

  get connected(): boolean {
    return this.#ws !== null || this.#sse !== null;
  }

  connect(url: string): void {
    this.disconnect();
    this.received = 0;
    const kind = streamKind(url);
    const h = this.#handlers;
    if (!kind) {
      h.status("error", "Use a ws://, wss://, http:// or https:// address.");
      return;
    }
    const onMessage = (data: unknown) => {
      if (typeof data !== "string") {
        h.errors([{ line: 0, error: "binary messages are not read; send text" }]);
        return;
      }
      const parsed = parseLiveMessage(data);
      this.received += parsed.events.length;
      if (parsed.events.length) h.events(parsed.events);
      if (parsed.errors.length) h.errors(parsed.errors);
    };
    h.status("connecting", `Connecting to ${url}…`);
    try {
      if (kind === "websocket") {
        const ws = new WebSocket(url);
        this.#ws = ws;
        ws.addEventListener("open", () => h.status("open", `Connected (WebSocket) to ${url}.`));
        ws.addEventListener("message", (e) => onMessage(e.data));
        ws.addEventListener("error", () => h.status("error", "The WebSocket reported an error (see the browser console for details)."));
        ws.addEventListener("close", (e) => {
          if (this.#ws !== ws) return;
          this.#ws = null;
          h.status("closed", `Closed${e.code ? ` (code ${e.code})` : ""}.`);
        });
      } else {
        const sse = new EventSource(url);
        this.#sse = sse;
        let opened = false;
        sse.addEventListener("open", () => {
          opened = true;
          h.status("open", `Connected (server-sent events) to ${url}.`);
        });
        sse.addEventListener("message", (e) => onMessage(e.data));
        // The recorder sends `event: end` when its run is over: stop here instead of letting the browser retry.
        sse.addEventListener("end", () => {
          if (this.#sse !== sse) return;
          this.#sse = null;
          sse.close();
          h.status("closed", "The run ended; the stream is closed.");
        });
        sse.addEventListener("error", () => {
          if (this.#sse !== sse) return;
          // EventSource retries by itself while CONNECTING; CLOSED means it gave up (wrong address, CORS, not text/event-stream).
          if (sse.readyState === EventSource.CLOSED) {
            this.#sse = null;
            h.status("error", "The stream closed. Check the address, CORS and that it serves text/event-stream.");
          } else if (opened) h.status("connecting", "Connection lost; the browser is retrying…");
          else h.status("connecting", `No answer from ${new URL(url).host} yet; trying again. Is it running, and may this site reach it? Your browser may ask for that.`);
        });
      }
    } catch (error) {
      this.disconnect();
      h.status("error", (error as Error).message);
    }
  }

  disconnect(): void {
    const ws = this.#ws;
    const sse = this.#sse;
    this.#ws = null;
    this.#sse = null;
    ws?.close();
    sse?.close();
    if (ws || sse) this.#handlers.status("closed", "Disconnected.");
  }
}
