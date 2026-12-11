// Generated from recorder/arrange.ts by `npm run recorder`; do not edit.
// Resource Graph arrange runner: arranges test data for a real test API from an ArrangeRequest, through adapters per
// kind (create, findByName, delete), and returns an ArrangeResult with the final names and external ids. It records
// the run in Resource Graph's event format with the recorder (file, live stream or `write`), so the site shows the run
// exactly like a simulated one. No DOM, no browser APIs, no dependencies: it runs in Node, Deno, Bun, a worker or a
// later service. Built into public/arrange.mjs by `npm run recorder`; the README documents it.
//
//   import { runArrangement } from "./arrange.mjs";
//   const run = await runArrangement(request, adapters, { library, file: "arrange.ndjson" });
//   const reporter = run.result.handles.users.reporter[0];   // { name, externalId, ... }
//   ...the tests...
//   await run.teardown();                                     // deletes what the blueprint says to clean up
import { decide } from "./arrange-blueprint.mjs";
import { parseArrangeRequest, planDestroy, planRequest, requestAction, resultFromEvents } from "./arrange-contract.mjs";
import { createRecorder, DependencyFailedError } from "./recorder.mjs";

/** What an adapter gets for one item. Plain data, so an adapter in any language can take the same shape. */

/** An id as the test API returned it: the id itself or an object with `id`. */

/** How one kind is made in the test API. Only `create` is required. */

function idOf(value                              )                     {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "object") return value.id === undefined || value.id === null ? undefined : String(value.id);
  return String(value);
}

/** Arranges a request against a real test API. Throws on a request that is not valid or cannot be planned. */
export async function runArrangement(input                          , adapters          , options             = {})                      {
  const parsed = parseArrangeRequest(input);
  if (!parsed.ok) throw new Error(`Not a valid arrange request: ${parsed.errors.join(" ")}`);
  const request = parsed.request;
  if (requestAction(request) === "destroy") return runDestroy(request, adapters, options);
  const plan = planRequest(request, options.library ?? { arrangements: [], blocks: [] });
  if ("errors" in plan) throw new Error(`The request cannot be planned: ${plan.errors.join(" ")}`);
  const { arrangement, resolved, items, naming } = plan;
  const missing = [...new Set(items.map((i) => i.kind))].filter((k) => typeof adapters[k]?.create !== "function");
  if (missing.length) throw new Error(`No adapter with "create" for ${missing.map((k) => `"${k}"`).join(", ")}.`);

  const now = options.now ?? (() => Date.now());
  const startedAt = new Date(now()).toISOString();
  const runId = options.runId ?? `${request.requestId}-${Math.floor(now()).toString(36)}`;
  const rec           = createRecorder({
    ...options,
    run: options.run ?? `${arrangement.name} · request ${request.requestId}`,
    concurrency: request.options?.concurrency ?? arrangement.concurrency ?? 8,
    retries: request.options?.retries ?? 0,
    info: { arrangement: arrangement.id, suite: request.scope.suite ?? arrangement.suite, revision: arrangement.revision, scope: "suite" },
  });

  const made = new Map                ();
  const adapterItems = new Map                     ();
  const toAdapter = (item             )              => {
    const node = resolved.byId.get(item.node) ;
    const needs = item.own
      .map((k) => made.get(k))
      .filter((e)              => !!e)
      .map((e) => ({ node: String(e.node), kind: e.kind, name: e.name, id: String(e.externalId ?? e.id) }));
    const a              = { key: item.key, node: item.node, kind: item.kind, name: item.name, index: item.index, attrs: { ...node.attrs }, needs, environment: request.environment, pipeline: request.scope.pipeline, run: naming.run };
    adapterItems.set(item.key, a);
    return a;
  };
  const settle = (item             , action                                 , externalId         , via                    ) => {
    if (action !== "failed") made.set(item.key, { id: externalId ?? item.key, name: item.name, kind: item.kind, externalId, node: item.node, action });
    rec.record({ event: "arrange.item", key: item.key, node: item.node, kind: item.kind, name: item.name, externalId, action, via });
  };

  // What is already there: an earlier result's resources, for "skip".
  const known = new Map                ();
  for (const r of options.known ?? []) if (r.externalId && r.action !== "failed") known.set(`${r.kind}\n${r.name}`, r.externalId);
  const existing = { has: (_reuse        , kind        , name        ) => known.has(`${kind}\n${name}`) };

  const work                     = [];
  const byNode = new Map                       ();
  for (const item of items) byNode.set(item.node, [...(byNode.get(item.node) ?? []), item]);
  // Nodes in wave order: every create registers its item before anything that needs it asks for it.
  for (const [nodeId, list] of byNode) {
    const node = resolved.byId.get(nodeId) ;
    const adapter = adapters[node.kind ];
    const attrs = { node: node.id, kind: node.kind , wave: node.wave };
    const shared = node.reuse !== "test" && node.ifExists !== "new";
    work.push(
      rec.step(node.label, node.id, async (step) => {
        const pending                     = [];
        const toMake                = [];
        for (const item of list) {
          if (decide(node, item, existing) === "skip") settle(item, "reused", known.get(`${item.kind}\n${item.name}`), "skip");
          else toMake.push(item);
        }
        const size = node.batch > 1 && adapter.createMany ? node.batch : 1;
        for (let i = 0; i < toMake.length; i += size) {
          const chunk = toMake.slice(i, i + size);
          const keys = chunk.map((c) => c.key);
          const dependsOn = [...new Set(chunk.flatMap((c) => c.waitFor))].filter((k) => !keys.includes(k));
          const label = chunk.length === 1 ? chunk[0].name : `${chunk[0].name} … ${chunk[chunk.length - 1].name}`;
          const run = async ()                                                                => {
            const out                                                       = [];
            const create                = [];
            for (const item of chunk) {
              const found = shared && adapter.findByName ? idOf(await adapter.findByName(item.name, toAdapter(item))) : undefined;
              if (found) out.push({ item, id: found, via: "lookup" });
              else create.push(item);
            }
            if (create.length > 1) {
              const ids = await adapter.createMany (create.map((c) => adapterItems.get(c.key) ?? toAdapter(c)));
              if (!Array.isArray(ids) || ids.length !== create.length) throw new Error(`createMany for ${node.kind} returned ${Array.isArray(ids) ? ids.length : "no"} ids for ${create.length} items`);
              create.forEach((c, j) => out.push({ item: c, id: idOf(ids[j]) }));
            } else if (create.length === 1) out.push({ item: create[0], id: idOf(await adapter.create(adapterItems.get(create[0].key) ?? toAdapter(create[0]))) });
            return out;
          };
          const options = { dependsOn, label, attrs, operation: `create${node.kind}` };
          const call = chunk.length === 1 ? step.create(node.kind , keys[0], run, options) : step.batch(node.kind , keys, run, options);
          pending.push(
            call.then(
              (out) => {
                for (const o of out) {
                  if (o.id === undefined) settle(o.item, "failed");
                  else settle(o.item, o.via ? "reused" : "created", o.id, o.via);
                }
              },
              () => {
                for (const item of chunk) settle(item, "failed");
              },
            ),
          );
        }
        await Promise.all(pending);
      }),
    );
  }
  await Promise.allSettled(work);

  const meta = { requestId: request.requestId, runId, arrangement, startedAt };
  let result = resultFromEvents({ ...meta, endedAt: new Date(now()).toISOString() }, resolved, rec.events         );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await rec.close();
  };

  return {
    get result() {
      return result;
    },
    events: rec.events,
    testEnded(test, outcome, got) {
      rec.record({ event: "test.ended", test, result: outcome, got });
    },
    async teardown() {
      const cleanup = request.options?.cleanup ?? "blueprint";
      const doomed = result.resources
        .filter((r) => r.action === "created" && r.externalId && (cleanup === "delete" || (cleanup === "blueprint" && r.cleanup === "delete")))
        .sort((a, b) => (resolved.byId.get(b.node)?.wave ?? 0) - (resolved.byId.get(a.node)?.wave ?? 0));
      const errors                          = [];
      // Newest wave first, so what others belong to goes last; within a wave all at once.
      const waves = [...new Set(doomed.map((r) => resolved.byId.get(r.node)?.wave ?? 0))];
      for (const wave of waves) {
        await Promise.all(
  doomed
            .filter((r) => (resolved.byId.get(r.node)?.wave ?? 0) === wave)
            .map(async (r) => {
              const del = adapters[r.kind]?.delete;
              if (!del) return;
              const item = adapterItems.get(r.key) ?? { key: r.key, node: r.node, kind: r.kind, name: r.name, index: r.index ?? 0, attrs: {}, needs: [], environment: request.environment, pipeline: request.scope.pipeline, run: naming.run };
              try {
                await del(r.externalId , item);
              } catch (error) {
                errors.push({ key: r.key, node: r.node, message: `${r.name} was not deleted: ${error instanceof Error ? error.message : String(error)}` });
              }
            }),
        );
      }
      await close();
      result = { ...result, status: errors.length ? "failed" : "cleaned-up", errors: [...result.errors, ...errors] };
      return result;
    },
  close,
  };
}

/**
 * A destroy: deletes what the target names through the adapters' `delete`, deepest first (actors and cases, then
 * permissions and memberships, then case types, teams, groups and users), one wave at a time. Every resource starts as
 * "done" in the event log and goes to deleting, then deleted (or stays failed, visibly).
 */
async function runDestroy(request                , adapters          , options            )                      {
  const previous = options.previous;
  const find = (runId        ) => {
    const found = typeof previous === "function" ? previous(runId) : previous && (previous.runId === runId || previous.requestId === runId) ? previous : undefined;
    return found ? { result: found } : undefined;
  };
  const plan = planDestroy(request, options.library ?? { arrangements: [], blocks: [] }, find);
  if ("errors" in plan) throw new Error(`The destroy cannot be planned: ${plan.errors.join(" ")}`);
  const missing = [...new Set(plan.resources.map((r) => r.kind))].filter((k) => typeof adapters[k]?.delete !== "function");
  if (missing.length) throw new Error(`No adapter with "delete" for ${missing.map((k) => `"${k}"`).join(", ")}.`);
  const now = options.now ?? (() => Date.now());
  const startedAt = new Date(now()).toISOString();
  const runId = options.runId ?? `${request.requestId}-${Math.floor(now()).toString(36)}`;
  const arrangement = plan.arrangement;
  const rec           = createRecorder({
    ...options,
    run: options.run ?? `Destroy ${arrangement?.name ?? `${plan.resources.length} resources`} · request ${request.requestId}`,
    concurrency: request.options?.concurrency ?? arrangement?.concurrency ?? 8,
    retries: request.options?.retries ?? 0,
    info: { action: "destroy", request: request.requestId, ...(arrangement ? { arrangement: arrangement.id, suite: arrangement.suite, revision: arrangement.revision } : {}) },
  });
  const targets = new Set(plan.resources.map((r) => r.key));
  for (const r of plan.resources)
    rec.record({ event: "resource.discovered", id: r.key, type: r.kind, label: r.name, parent: r.needs?.find((k) => targets.has(k)), state: "done" });
  const naming = { run: "", pipeline: request.scope.pipeline };
  for (const [w, wave] of plan.waves.entries()) {
    const byKind = new Map                     ();
    for (const r of wave) byKind.set(r.kind, [...(byKind.get(r.kind) ?? []), r]);
    await Promise.allSettled(
      [...byKind].map(([kind, list]) =>
        rec.step(kind, `delete${kind}`, async (step) => {
          await Promise.allSettled(
            list.map(async (r) => {
              const item              = { key: r.key, node: r.node ?? kind, kind, name: r.name ?? r.key, index: 0, attrs: {}, needs: [], environment: request.environment, pipeline: naming.pipeline, run: naming.run };
              const node = r.node ? plan.resolved?.byId.get(r.node) : undefined;
              try {
                await step.create(kind, r.key, () => adapters[kind].delete (r.externalId, item), {
                  action: "delete",
                  label: r.name,
                  operation: `delete${kind}`,
                  attrs: { node: r.node ?? kind, kind, wave: node?.wave ?? plan.waves.length - w },
                });
                rec.record({ event: "arrange.item", key: r.key, node: r.node ?? kind, kind, name: r.name ?? r.key, externalId: r.externalId, action: "deleted" });
              } catch {
                rec.record({ event: "arrange.item", key: r.key, node: r.node ?? kind, kind, name: r.name ?? r.key, externalId: r.externalId, action: "failed" });
              }
            }),
          );
        }),
      ),
    );
  }
  const result = resultFromEvents(
    { requestId: request.requestId, runId, arrangement: arrangement ?? { id: "", name: `${plan.resources.length} resources`, revision: 0 }, startedAt, endedAt: new Date(now()).toISOString(), action: "destroy" },
    plan.resolved,
    rec.events         ,
  );
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await rec.close();
  };
  return {
  result,
    events: rec.events,
    testEnded(test, outcome, got) {
      rec.record({ event: "test.ended", test, result: outcome, got });
    },
    async teardown() {
      await close();
      return result;
    },
  close,
  };
}

export { DependencyFailedError };
