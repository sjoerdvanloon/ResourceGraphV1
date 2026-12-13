import assert from "node:assert/strict";
import { test } from "node:test";
import { SseParser } from "../src/core/sse.ts";

const stream = 'id: 3\ndata: [1,\ndata: 2]\n\n: a comment\r\n\r\nid: 4\r\ndata:[3]\r\n\r\nevent: end\ndata: {}\n\n';

test("server-sent events: the same messages however the text is cut up", () => {
  const expected = [
    { event: "message", data: "[1,\n2]", id: "3" },
    { event: "message", data: "[3]", id: "4" },
    { event: "end", data: "{}", id: "4" },
  ];
  for (let size = 1; size <= stream.length; size++) {
    const parser = new SseParser();
    const messages = [];
    for (let i = 0; i < stream.length; i += size) messages.push(...parser.feed(stream.slice(i, i + size)));
    assert.deepEqual(messages, expected, `in pieces of ${size}`);
  }
});

test("server-sent events: a message that was cut off is not given, and the id goes on after a reconnect", () => {
  const parser = new SseParser("7");
  assert.deepEqual(parser.feed("data: half"), []);
  assert.deepEqual(new SseParser("7").feed("data: x\n\n"), [{ event: "message", data: "x", id: "7" }]);
});
