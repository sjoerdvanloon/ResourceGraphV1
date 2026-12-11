// Generated from recorder/recorder.ts by `npm run recorder`; do not edit.
// Resource Graph recorder: times the calls of a real script and writes them as Resource Graph's event format,
// version 2 (one JSON object per line, NDJSON). No dependencies. Built into public/recorder.mjs by
// `npm run recorder` (Node strips the types); the README documents the format and the API.
//
//   import { createRecorder } from "./recorder.mjs";
//   const rec = createRecorder({ run: "seed 12 Dec", file: "seed.ndjson", serve: 5299, concurrency: 8 });
//   await rec.step("Users", "createUser", async (s) => {
//     await s.create("User", "u1", () => api.createUser({ name: "Ada" }));
//   });
//   await rec.close();
//
// File output and the live server use node:fs and node:http (Node 20.16 or later); elsewhere pass `write`.

export const EVENT_FORMAT_VERSION = 2;
const MAX_TEXT = 500;
const BACKLOG_CHUNK = 500;

/** What a script records with: the recorder itself, or a step (whose calls and steps are inside it). */

/** Thrown by `create` when one of its dependencies failed; the resource is marked failed without a call. */
export class DependencyFailedError extends Error {
           dependency        ;
  constructor(id        , dependency        ) {
    super(`${id} was not created: its dependency ${dependency} failed`);
    this.name = "DependencyFailedError";
    this.dependency = dependency;
  }
}

function builtin                          (name   )              {
  const proc = (globalThis                                                                ).process;
  const mod = proc?.getBuiltinModule?.(`node:${name}`);
  if (!mod) throw new Error(`The recorder's "${name === "fs" ? "file" : "serve"}" option needs Node 20.16 or later; pass "write" instead.`);
  return mod               ;
}

function message(error         )         {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

function defaultNow()         {
  const perf = (globalThis                                                            ).performance;
  return perf?.timeOrigin ? Math.round((perf.timeOrigin + perf.now()) * 1000) / 1000 : Date.now();
}

const sleep = (ms        ) => new Promise      ((resolve) => setTimeout(resolve, ms));

export function createRecorder(options                 )           {
  if (!options || typeof options.run !== "string" || !options.run.trim()) throw new Error('createRecorder needs a "run" name');
  const now = options.now ?? defaultNow;
  const events                            = [];
  const clients = new Set              ();
  const known = new Map                       ();
  const waiting                 = [];
  const limit = options.concurrency && options.concurrency > 0 ? Math.floor(options.concurrency) : Infinity;
  let running = 0;
  let calls = 0;
  let steps = 0;
  let closed = false;

  const fs = options.file ? builtin("fs") : null;
  if (fs && options.file) fs.writeFileSync(options.file, "");

  function emit(event                         )       {
    const line                          = { v: EVENT_FORMAT_VERSION, ...event, ts: now() };
    for (const key of Object.keys(line)) if (line[key] === undefined) delete line[key];
    events.push(line);
    const text = `${JSON.stringify(line)}\n`;
    if (fs && options.file) fs.appendFileSync(options.file, text);
    options.write?.(text);
    for (const res of clients) res.write(`id: ${events.length}\ndata: ${text}\n`);
  }

  async function acquire()                {
    if (running < limit) {
      running++;
      return;
    }
    await new Promise      ((resolve) => waiting.push(resolve));
  }

  function release()       {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }

  async function call   (kind        , ids                   , fn                      , opts               , step                    )             {
    if (typeof kind !== "string" || !kind) throw new Error("create needs a kind");
    const list = [...new Set(ids.map(String))];
    if (!list.length || list.some((id) => !id)) throw new Error("create needs a non-empty id");
    const deps = [...new Set((opts.dependsOn ?? []).map(String))];
    let settle                        ;
    const done = new Promise      ((resolve, reject) => {
      settle = (ok) => (ok ? resolve() : reject(new Error("failed")));
    });
    done.catch(() => undefined);
    const deleting = opts.action === "delete";
    for (const id of list) {
      known.set(id, done);
      if (!deleting) emit({ event: "resource.discovered", id, type: kind, label: list.length === 1 ? opts.label : undefined, parent: opts.parent });
      for (const dep of deps) if (dep !== id && !deleting) emit({ event: "edge.added", from: id, to: dep, kind: "depends" });
    }
    for (const dep of deps) {
      const pending = known.get(dep);
      if (!pending || list.includes(dep)) continue;
      try {
        await pending;
      } catch {
        for (const id of list) emit({ event: "resource.state", id, state: "failed" });
        settle(false);
        throw new DependencyFailedError(list[0], dep);
      }
    }
    for (const id of list) emit({ event: "resource.ready", id });
    await acquire();
    const callId = `c${++calls}`;
    emit({
      event: "call.started",
      call: callId,
      resource: list[0],
      resources: list.length > 1 ? list : undefined,
      parent: opts.parent,
      label: opts.label,
      operation: opts.operation ?? step?.operation,
      collection: opts.collection ?? step?.collection,
      step: step?.id,
      attrs: opts.attrs && Object.keys(opts.attrs).length ? opts.attrs : undefined,
      action: deleting ? "delete" : undefined,
    });
    const retries = Math.max(0, Math.floor(opts.retries ?? options.retries ?? 0));
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await fn();
          emit({ event: "call.succeeded", call: callId });
          settle(true);
          return result;
        } catch (error) {
          if (attempt > retries) {
            emit({ event: "call.failed", call: callId, error: message(error) });
            settle(false);
            throw error;
          }
          emit({ event: "call.retried", call: callId, attempt: attempt + 1, error: message(error) });
          if (options.retryDelayMs) await sleep(options.retryDelayMs * attempt);
        }
      }
    } finally {
      release();
    }
  }

  function scope(step                    )        {
    return {
      create: (kind, id, fn, opts = {}) => call(kind, [id], fn, opts, step),
      batch: (kind, ids, fn, opts = {}) => call(kind, ids, fn, opts, step),
      step: async (collection, operation, fn, opts = {}) => {
        const context              = { id: `s${++steps}`, operation: String(operation), collection: String(collection) };
        emit({ event: "step.started", step: context.id, operation: context.operation, collection: context.collection, parent: step?.id, label: opts.label });
        try {
          const result = await fn(scope(context));
          emit({ event: "step.ended", step: context.id });
          return result;
        } catch (error) {
          emit({ event: "step.ended", step: context.id, error: message(error) });
          throw error;
        }
      },
    };
  }

  emit({ ...options.info, event: "run.info", name: options.run.trim().slice(0, 120), source: "recorded", concurrency: Number.isFinite(limit) ? limit : undefined });

  let server                    = null;
  let ready                              = Promise.resolve(undefined);
  if (options.serve !== undefined) {
    const { port, host = "127.0.0.1" } = typeof options.serve === "number" ? { port: options.serve } : options.serve;
    const http = builtin("http");
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
      // Lets a page on https://… reach this server on the person's own machine (Chrome's Private Network Access).
      "Access-Control-Allow-Private-Network": "true",
    };
    const srv = http.createServer((req, res) => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      const path = (req.url ?? "/").split("?")[0];
      if (req.method !== "GET" || (path !== "/events" && path !== "/")) {
        res.writeHead(404, { ...cors, "Content-Type": "text/plain" });
        res.end("Resource Graph recorder: the events are at /events\n");
        return;
      }
      res.writeHead(200, { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      // After a reconnect the browser sends the last id it saw; send only what it missed.
      const last = Number(req.headers["last-event-id"] ?? 0);
      const from = Number.isInteger(last) && last > 0 && last <= events.length ? last : 0;
      for (let i = from; i < events.length; i += BACKLOG_CHUNK) {
        const chunk = events.slice(i, i + BACKLOG_CHUNK);
        res.write(`id: ${i + chunk.length}\ndata: ${JSON.stringify(chunk)}\n\n`);
      }
      if (closed) {
        res.write("event: end\ndata: {}\n\n");
        res.end();
        return;
      }
      clients.add(res);
      req.on("close", () => clients.delete(res));
    });
    server = srv;
    ready = new Promise((resolve, reject) => {
      srv.on("error", reject);
      srv.listen(port, host, () => {
        const address = srv.address();
        const actual = typeof address === "object" && address ? address.port : port;
        const url = `http://${host.includes(":") ? `[${host}]` : host}:${actual}/events`;
        (options.log ?? ((m        ) => console.error(m)))(`Resource Graph live stream: ${url} (open the Live tab and connect to it)`);
        resolve(url);
      });
    });
    ready.catch(() => undefined);
  }

  const root = scope(null);
  return {
    ...root,
  events,
  ready,
    record(event) {
      if (!event || typeof event.event !== "string" || !event.event) throw new Error('record needs an "event" name');
      if (closed) throw new Error("The recorder is closed");
      // The recorder stamps the version and the time itself.
      const rest                          = { ...event };
      delete rest.ts;
      delete rest.v;
      emit(rest);
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const res of clients) {
        res.write("event: end\ndata: {}\n\n");
        res.end();
      }
      clients.clear();
      const srv = server;
      if (!srv) return;
      await ready.catch(() => undefined);
      await new Promise      ((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    },
  };
}
