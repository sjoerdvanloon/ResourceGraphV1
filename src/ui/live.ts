// A live stream straight from the browser: a WebSocket (ws://, wss://) or server-sent events (http://, https://).
import type { GraphEvent } from "../core/events.ts";
import { parseLiveMessage, type LineError } from "../core/ndjson.ts";
import { SseParser } from "../core/sse.ts";
import type { Session } from "./session.ts";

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
  /** Reading the online worker's stream, which needs a key; aborting it ends that. */
  #keyed: AbortController | null = null;
  #handlers: LiveHandlers;
  #session: Session;
  received = 0;

  constructor(handlers: LiveHandlers, session: Session) {
    this.#handlers = handlers;
    this.#session = session;
  }

  get connected(): boolean {
    return this.#ws !== null || this.#sse !== null || this.#keyed !== null;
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
      } else if (this.#session.needsKey(url)) {
        const keyed = new AbortController();
        this.#keyed = keyed;
        void this.#follow(url, keyed, onMessage);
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
            const signIn = this.#session.signIn && this.#session.name === null;
            h.status("error", `The stream closed. ${signIn ? "For the online worker, sign in first. Otherwise check" : "Check"} the address, CORS and that it serves text/event-stream.`);
          } else if (opened) h.status("connecting", "Connection lost; the browser is retrying…");
          else h.status("connecting", `No answer from ${new URL(url).host} yet; trying again. Is it running, and may this site reach it? Your browser may ask for that.`);
        });
      }
    } catch (error) {
      this.disconnect();
      h.status("error", (error as Error).message);
    }
  }

  /** What EventSource does, with a key in a header: reads the stream, and after a lost connection goes on where it was. */
  async #follow(url: string, keyed: AbortController, onMessage: (data: unknown) => void): Promise<void> {
    const h = this.#handlers;
    const stop = (status: LiveStatus, detail: string) => {
      if (this.#keyed !== keyed) return;
      this.#keyed = null;
      keyed.abort();
      h.status(status, detail);
    };
    let lastId = "";
    let wait = 1_000;
    while (this.#keyed === keyed) {
      try {
        const headers = await this.#session.headers(url);
        const answer = await fetch(url, { headers: { ...headers, ...(lastId ? { "Last-Event-ID": lastId } : {}) }, cache: "no-store", signal: keyed.signal });
        if (answer.status === 404) return stop("error", "The worker does not know this run.");
        if (answer.status === 401 || answer.status === 403) return stop("error", "The worker did not accept this page's key. Reload the page and try again.");
        if (!answer.ok || !answer.body) throw new Error(`The worker answered ${answer.status}.`);
        h.status("open", `Connected to ${new URL(url).host}.`);
        const parser = new SseParser(lastId);
        const reader = answer.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (this.#keyed !== keyed) return;
          if (done) break;
          for (const message of parser.feed(value)) {
            if (message.event === "end") return stop("closed", "The run ended; the stream is closed.");
            if (message.event !== "message") continue;
            onMessage(message.data);
            lastId = message.id;
            wait = 1_000;
          }
        }
        h.status("connecting", "Connection lost; trying again…");
      } catch (error) {
        if (this.#keyed !== keyed) return;
        // The free plan sleeps when nobody calls, and takes up to a minute to answer again.
        const asleep = error instanceof TypeError ? `No answer from ${new URL(url).host} yet; it may be waking up, which takes about a minute.` : (error as Error).message;
        h.status("connecting", `${asleep} Trying again…`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 15_000);
    }
  }

  disconnect(): void {
    const ws = this.#ws;
    const sse = this.#sse;
    const keyed = this.#keyed;
    this.#ws = null;
    this.#sse = null;
    this.#keyed = null;
    ws?.close();
    sse?.close();
    keyed?.abort();
    if (ws || sse || keyed) this.#handlers.status("closed", "Disconnected.");
  }
}
