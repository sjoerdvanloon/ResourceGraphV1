// Reads server-sent events out of text that arrives in pieces. The browser's EventSource does this too, but cannot send
// a key with its request, and a key must never be in an address.

export interface SseMessage {
  /** "message" unless the server named it. */
  event: string;
  data: string;
  /** The newest id so far, to send as Last-Event-ID after a lost connection. */
  id: string;
}

export class SseParser {
  #rest = "";
  #event = "";
  #data: string[] = [];
  #id: string;

  constructor(lastId = "") {
    this.#id = lastId;
  }

  /** The messages that are complete after this piece. One that is cut off at the end of a stream is never given. */
  feed(text: string): SseMessage[] {
    const messages: SseMessage[] = [];
    const lines = (this.#rest + text).split(/\r\n|\n|\r(?!$)/);
    this.#rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line === "") {
        if (this.#data.length) messages.push({ event: this.#event || "message", data: this.#data.join("\n"), id: this.#id });
        this.#event = "";
        this.#data = [];
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") this.#data.push(value);
      else if (field === "event") this.#event = value;
      else if (field === "id" && !value.includes("\0")) this.#id = value;
    }
    return messages;
  }
}
