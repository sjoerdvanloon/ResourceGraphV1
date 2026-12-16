# Resource Graph

**Test data arranged and destroyed, live.** Resource Graph receives a graph of test data from another system (a test
pipeline sends what its tests need: users, groups and teams, case types with permissions, cases with their actors),
**arranges or destroys** it in the background, and **shows it happening**: the calls in flight, the graph building up
or coming down, each resource's state, retries and failures, and at the end the final names and ids it handed over.

- A calling system in **C#** sends typed classes and gets its final objects back, ids, names and passwords filled in:
  contract version 3, with a client package and a worker in [`dotnet/`](dotnet/README.md).
- A **request** (contract version 2) says `arrange` (with the graph as an arrangement) or `destroy` (an earlier run's
  id, or a graph of resources with their external ids). Version 1 requests are still read, as arrange.
- An **arrange run** makes or finds everything in waves (by dependency depth): pending, in progress, done or failed.
  The tests get named handles with final names and external ids (`env.users.reporter`, `env.cases[0]`).
- A **destroy run** deletes in reverse dependency order: cases and actors first, then permissions and memberships,
  then case types, teams, groups and users. The graph empties visibly: deleting, then deleted; a failed delete stays
  visible. What the arrange run reused (it existed before) stays.

**Runs** is the home page: the requests received (action, source, status, started, duration, resources), the one
running now above them, and the ways in. Opening a run shows its **live graph** as the main view, with Hierarchy,
Steps, Waterfall, Events and Timing next to it, **Handed over** (final names and external ids, or what was torn down, and the
tests) and **Trend** (arrange time per pipeline, steps that fail now and then). "Destroy this run" sends a destroy
request for everything an arrange run made. "Delete this run" (or Delete on its row in the list) removes a run from
this browser, after asking; it deletes nothing in a test environment. Simple mode hides the developer views and uses
plainer sentences.

**Later: authoring.** Writing blueprints in the site comes later; for now the graph comes from the calling system. The
early pages are behind "Later: authoring": **Arrangements** (the library with blocks, import and export as a
`resourcegraph.arrange` file), **Blueprint** (the editable tree, reuse and if-exists per node, "In a test" code, Arrange
now) and **Insights** (arrange time per pipeline and suggestions, biggest saving first, each worked out by replaying
the newest runs with the change). A first visit gets a simulated history of ten pipelines, so there is something to
look at. To start with an empty list instead (only the runs you send or open), open the page once with `?noseed`
(`http://localhost:5291/?noseed`): this browser then never gets the simulated history. Runs that are already there go
with "Remove the simulated runs" above the list, which also keeps them from coming back.

Live at **https://resourcegraph.sjoerdvanloon.nl** (also `https://resourcegraphv1.vercel.app`). Everything on it
works without an account, and what you open or simulate stays in your browser. Only the online worker's runs need you to
sign in; their list then loads by itself. Signed in, `/admin` has the keys for the systems that send graphs to the online
worker, and shows whether everything it depends on works.

```
npm install
npm run dev      # http://localhost:5291
npm run check    # typecheck, lint, tests (fail on skipped), build
```

See [AGENTS.md](AGENTS.md) for how the code is laid out.

## Where it came from

The successor of the owner's Vue prototype [resource_state_vis](https://github.com/sjoerdvanloon/resource_state_vis)
(folder `rmv/`, commit `efa198e57a758502277fb1d27eb1a265aa551371`): a flat list of resources with a type filter and
completed / in-progress / pending toggles, fed from the console (`public/console-examples.html`). This app keeps the
filters and the console API (the old `ResourceManager` names still work) and turns the list into a graph built by many
concurrent calls. The prototype repository is unchanged; no code was copied over verbatim.

## Ways in

On the site itself, requests come in three ways. The [C# worker](dotnet/README.md) takes them over HTTP, on your own
computer or [online](docs/DEPLOYMENT.md), and the site lists its runs under "Saved by a worker" and shows them live:

- **Simulate a request** (Runs): pick one of the example graphs and send it as an arrange request, as a test pipeline
  would. It runs against a simulated test API with made-up names and plays in real time. Then "Destroy this run".
- **Open a file** (Runs): an arrange or destroy request (received and run straight away), a result (with or without
  its events), a saved run, or an NDJSON event log from the runner.
- **Live** (Runs, or the Live tab of a run): the runner or the C# worker streams its events over server-sent events or a
  WebSocket. A link `#runs/live/<encoded address>` fills the address in (the C# client prints one); you still press
  Connect yourself.

In a run, the side panel has **Playback** (play, pause, scrub, ×0.25 to ×100, another event log), **Live** and, for
developers, **Script**: the generic scenario simulator below.

- **Script**: four built-in scenarios with knobs for speed, concurrency, failure rate and retries. **Case
  management** is a creation script: users, groups and teams, memberships (a user in a group or team), permissions (a
  group, team or user gets a role on a case type), cases (with a subject and a reporter) and actors (a case linked to its
  reporter and its handler). Each resource
  waits until what it needs is created; latency is set per kind with jitter, and users, memberships, permissions and
  cases can be created in batches. Every scenario creates its resources in steps (a collection and an operation, such
  as "Cases" / "createCase"), and case, actor and permission calls carry the case type as an attribute. The discovery
  scenarios (cloud deployment, web crawler, package resolver) add
  latency, fan-out and the maximum number of nodes (up to 20,000). The same seed and knobs give the same run. "Run at
  once" skips the waiting.
- **Playback**: paste or upload an NDJSON log (under "Another event log"), or load the sample (`public/examples/sample.ndjson`), then play it at
  ×0.25 to ×100, pause, and scrub back and forth on the timeline. "Replay the current graph" replays whatever was just
  built; "Download log" saves it.
- **Live** (the tab): type a WebSocket (`ws://`, `wss://`) or server-sent events (`http://`, `https://`) address. The browser
  connects directly, so the stream must allow this page's origin (CORS for SSE). Each message is one event, a JSON
  array of events or several NDJSON lines.
- **Console**: `window.resourceGraph` (`emit`, `discover`, `start`, `succeed`, `fail`, `retry`, `edge`, `state`,
  `simulate`, `stats`, `log`, `clear`; `resourceGraph.help()` lists them). Examples at
  [/console-examples.html](public/console-examples.html).

- **Saved by a worker** (Runs): the runs a C# worker keeps in PostgreSQL. Give its address (normally
  `http://127.0.0.1:5310`), press Show runs and open one: it shows as it happened, or live when it still runs. A run that a later run
  destroyed says **Destroyed**, or how much is left, with a link to that run.

## The run bar

At the top: the run you are looking at (any saved run, or the current one before it is saved), the run to **compare
with** (by default the newest other run of the same scenario, or None), how long the whole run took and the change
against the compare run, a one-line model (collections in order, with their kinds), and one sentence naming the step
most worth speeding up. On opening the page the newest saved run is shown.

## Views

- **Steps** (the default): one card per step, that is a collection and an operation such as "Cases" / "createCase",
  summed over all its calls. Steps sit in their collection's column, columns in dependency order. A card shows a
  done/failed bar, one main number (total call time, p95 or the number of calls), the calls, failures and retries, and
  the change against the compare run; a thick outline means the step is on the critical path. Choose a step: the steps
  it needs first and the steps that wait for it light up with a tag, and the details show its calls, total and mean,
  p95, waiting time, how much shorter the whole run gets if this step is twice as fast (rescheduled as below), the step
  in every saved run, and its slowest calls. Group by collection, by wave (how many steps deep it waits), or by any
  attribute the calls carry (`caseType`, `role`, …), which splits a step per value.
- **Instances**: the calls of one step (or of every step), slowest first, grouped by status, by step or by an
  attribute. Choose one for its details.
- **Hierarchy**: the same resources in layers from left to right, one layer per kind in order of creation: users →
  groups and teams → case types → cases. Kinds that only join two others (memberships, permissions, actors) are drawn
  as edges coloured by their state; click one for its details. Every kind starts collapsed into one node with a count;
  deselect a kind to see its resources. A tall layer wraps into columns, labels show once the rows are far enough
  apart (zoom in for them on big runs). The layout is recomputed a few times a second while a run builds up.
- **Large graph**: every resource placed once near its parent (WebGL, smooth up to 20,000 nodes), for the shape of a
  big run.
- **Waterfall**: every call on one time axis, grouped by kind: a thin line while it waits for its dependencies, a light
  bar while it waits for a free slot, a solid bar while it runs (a red tick per retry). Calls on the critical path are
  outlined; "Critical path only" hides the rest. Hover for the times, click for the details.
- **Timing**: the makespan, the concurrency, and per kind the number of calls, total, mean and p95 duration, the mean
  wait for dependencies and for a slot, and the time on the critical path. Above it, **where speeding up helps most**
  (below).
- **Events**: every event of the run in order, as a table: the time since the start, the type and the main fields (call,
  resource, step, label, action, parent or via, state, error). It fills in while a stream is connected and keeps the
  newest row in view until you scroll up ("Back to the latest event" returns). With Playback it shows the events up to
  the slider and marks the current one. Filter by type with the chips; choose a row for its resource in the details
  (arrows and Enter work too); `{}` shows the event's JSON as the page holds it (checked, unknown fields left out). Only
  the rows in view are drawn, so tens of thousands of events scroll smoothly.

**Simple mode** (the switch at the top, remembered in this browser) is for people who are not developers: the same
data with less of it. Plain words instead of p95, makespan and critical path; one number per step (how long it was
busy: the wall-clock time while any of its calls ran, so it fits within the whole run) plus the done/failed bar; no
compare run, deltas, history table, retries, waiting times or throughput; steps grouped by collection only; no Timing
tab; and in the Runs matrix only the time per step.

The **critical path** (the counter at the top; click it to highlight it in both graphs) starts at the call that
finished last and walks back through whatever held each call up: the dependency that finished last, or, when the call
then still waited for a slot, the call that freed that slot.

### Where speeding up helps most

For each kind, and for the longest single calls on the critical path, the timing tab makes those calls X% faster
(10–90%, default 50%) and schedules the recorded run again: the same dependency graph, the same concurrency, each call
starting as soon as what it needs is done and a slot is free (in the order they became ready). The rows are ranked by
the time saved. Two grey reference rows show every call faster, and twice the concurrency.

What it can and cannot tell:

- It compares with the same model run at the recorded speeds (shown next to the recorded makespan; for the simulator
  they match), so the scheduling model's own error mostly cancels out.
- Dependencies are what the run waited for: a `depends` edge the run did not wait for (the call started before the
  other finished) is not a constraint. A call asked for within 10 ms after another finished is taken to follow it (a
  script awaiting one call before the next); a longer unexplained gap is kept as a fixed delay.
- Retries and back-off are part of a call's duration and get faster with it. Failures are not made less likely.
- A queue that hands out slots first come, first served can get slower when some calls get faster (they change the
  order); the table shows that as "slower" rather than hiding it.
- Batch calls are one call: making a kind faster makes its batches faster.
- The concurrency comes from the run (`run.info`); when it is missing, the peak number of calls in flight is used.

## Runs

Every run is kept in this browser (IndexedDB): a simulation when it finishes (or "(stopped)" when another starts), a
loaded log, a live stream when it closes, an imported file. The **Runs** tab lists them with their source, date, size
and makespan. Above the list, **Compare runs** is a matrix of steps × the newest eight runs that share most of their
steps with B: each cell the total call time with the calls under it, shaded by time, a column with the change from A
to B, and a sentence on what changed most and which step of B to speed up next. Open a run (it loads at its end, ready
to replay, in the steps view), rename it, export it as a `.run.json` file, delete it, or import a run file or a
recorder's NDJSON. Pick a run as A and another as B; below the list, A and B in detail: makespan and counts, per kind
the mean, p95 and time on the critical path, and how the critical path changed (its kinds in order, and the resources
on only one of the two paths). The run file is
`{ "format": "resourcegraph.run", "version": 1, "run": { id, name, createdAt, source, summary, events, ... } }`.
Storage sits behind a small `RunStore` interface; AGENTS.md describes how a PostgreSQL-backed store would plug in.

**Why not EventLog or PerfDash** (the owner's shared modules): EventLog is an audit log of domain changes in a host's
own database, written by a trusted server with an actor and a tenant; PerfDash aggregates a host's request and
database metrics. A run here is a self-contained timing trace of one script or simulation, kept whole so it can be
replayed and rescheduled, with no server, no actor and no host application. Neither fits without bending it; the run
store follows their example of keeping storage behind an adapter instead.

## Event format, version 2

One JSON object per event. `event` says what happened; `ts` is milliseconds (a Unix epoch time or any clock that only
moves forward; an ISO date string is accepted too, and a missing `ts` means "now"). `v` (1 or 2) is optional; writers
write `"v":2`. Ids are strings (numbers are turned into strings). Unknown fields are ignored. Version 2 adds the rows
marked **v2**; a version-1 log is a valid version-2 log without them.

| `event` | Fields | Meaning |
| --- | --- | --- |
| `call.started` | `call`, `resource`?, `resources`? (**v2**), `parent`?, `label`?, `operation`? (**v2**), `collection`? (**v2**), `step`? (**v2**), `attrs`? (**v2**), `action`? | A call started (it got a slot). `resource` is what it resolves; a batch call lists every resource it creates in `resources`; `parent` is the resource whose work started it. `operation` is what the call does (`createUser`), `collection` the group it belongs to (`Users`), `step` the id of the run's step that made it. `attrs` (**v2**, an object of up to 20 text, number or true/false values) are the call's own attributes, such as `{"caseType":"Complaint"}`, which the steps view can group by. `action` (`delete`) marks a call that deletes its resources (a destroy run): they go to `deleting`, then `deleted` or `failed` |
| `step.started` (**v2**) | `step`, `operation`?, `collection`?, `parent`?, `label`? | A step of the script began (`Users` / `createUser`). `parent` is the step it runs in, so steps nest |
| `step.ended` (**v2**) | `step`, `error`? | The step ended; `error` when it threw |
| `resource.ready` (**v2**) | `id` | The resource's dependencies are done; from now on it only waits for a slot |
| `run.info` (**v2**) | `name`?, `source`? (`simulated`, `replayed`, `live`, `recorded`), `concurrency`?, `arrangement`?, `suite`?, `revision`?, `scope`?, `action`? (`arrange`, `destroy`), `request`? | Describes the run; `concurrency` is the limit it ran with, used when the timing views reschedule it. An arrange run names its arrangement, suite and blueprint revision; a destroy run says `"action":"destroy"` |
| `test.ended` (**v2**) | `test`, `got`?, `result` (`passed`, `failed`, `skipped`) | After an arrange run: a test that used the data ended; `got` says what it was given (`LR-001, reporter user-03`) |
| `call.succeeded` | `call` | The call finished well |
| `call.failed` | `call`, `error`? | The call gave up |
| `call.retried` | `call`, `attempt`? (≥ 2), `error`? | The current attempt failed and a new one starts now |
| `resource.discovered` | `id`, `type`, `label`?, `parent`?, `via`?, `state`? | A resource became known. `parent` makes it a child in the discovery tree; `via` is the call that found it; `state` is the state it starts in (`done` for what a destroy run will delete) |
| `edge.added` | `from`, `to`, `kind`? (`child` or `depends`, default `child`) | An extra edge. `depends`: `from` needs `to` |
| `resource.state` | `id`, `state` (`pending`, `in_progress`, `done`, `failed`, `deleting`, `deleted`) | Sets the state directly; from then on calls no longer change it |

```
{"v":2,"event":"run.info","ts":1765443600000,"name":"seed 12 Dec","source":"recorded","concurrency":4}
{"v":2,"event":"step.started","ts":1765443600000,"step":"s1","operation":"loadApi","collection":"Setup"}
{"v":2,"event":"resource.discovered","ts":1765443600000,"id":"api","type":"API"}
{"v":2,"event":"resource.ready","ts":1765443600000,"id":"api"}
{"v":2,"event":"call.started","ts":1765443600005,"call":"c1","resource":"api","label":"GET /api","operation":"loadApi","collection":"Setup","step":"s1"}
{"v":2,"event":"call.retried","ts":1765443600300,"call":"c1","attempt":2,"error":"timeout"}
{"v":2,"event":"call.succeeded","ts":1765443600650,"call":"c1"}
{"v":2,"event":"step.ended","ts":1765443600650,"step":"s1"}
{"v":2,"event":"resource.discovered","ts":1765443600650,"id":"orders","type":"Endpoint","parent":"api","via":"c1"}
{"v":2,"event":"edge.added","ts":1765443600651,"from":"orders","to":"db","kind":"depends"}
```

**Timing.** `resource.discovered` is when a resource was asked for, `resource.ready` when what it needs was done,
`call.started` when it got a slot, and `call.succeeded` / `call.failed` when it finished. So a creation waits for its
dependencies (discovered → ready), then for a free slot (ready → started), then runs (started → finished). Without
`resource.ready` (version 1) the timing views take the moment its last dependency finished.

How state is derived: a discovered resource is pending; it is in progress while one of its calls runs; when none runs
any more it is failed if one of its calls failed, else done. A call or edge that names an unknown resource creates it
(type `unknown`) until a `resource.discovered` fills it in. Repeated discoveries and events for unknown calls are
counted as ignored. In an NDJSON log, blank lines and lines starting with `#` or `//` are skipped and a bad line is
reported by number without losing the rest; the log is sorted by `ts` before replay.

## Arrange or destroy request and result, version 2

The contract with a calling system (a test framework or pipeline). Today the site opens both as files; later a service
takes requests over HTTP and runs them in the background with the same headless runner (see AGENTS.md, "Later: running
as a service"). Types, checks and JSON Schemas are in `src/core/arrange/contract.ts`; the schemas are served at
[`/schemas/arrange-request.v2.json`](public/schemas/arrange-request.v2.json) and
[`/schemas/arrange-result.v2.json`](public/schemas/arrange-result.v2.json) (`npm run schemas` writes them; a test fails
when they are out of date). Version 1 ([request](public/schemas/arrange-request.v1.json),
[result](public/schemas/arrange-result.v1.json)) had no `action`; its files are still read, as an arrange.

**ArrangeRequest** (`format: "resourcegraph.arrange-request"`, `version: 2`):

| Field | Meaning |
| --- | --- |
| `action` | `arrange` (make the data) or `destroy` (tear it down) |
| `requestId` | The caller's id. The same id gives the same run tag, so the names are reproducible |
| `arrangement` | `{ "inline": <arrangement>, "blocks": [...] }` or `{ "ref": { "id": "leave-request-team", "revision": 3 } }`; required to arrange, optional to destroy (it only gives the order) |
| `target` | To destroy: `{ "runId": "…" }` (everything that run made, never what it reused) or `{ "resources": [{ "key", "kind", "externalId", "name"?, "node"?, "needs"? }] }` |
| `scope` | `{ "pipeline": "482", "suite": "Case handling", "test": "opens a leave request" }`; only `pipeline` is required |
| `environment` | The test environment by name (`test-03`); its API address and secrets are configured on the server |
| `options` | `concurrency` (1–64), `retries` (0–10), `cleanup`: `blueprint` (each item as its blueprint says), `keep` or `delete` |
| `callback` | `{ "url": "https://…" }`: where the result is posted when it is ready or failed |

A request never carries secrets: a field whose name looks like one (`token`, `password`, `apiKey`, …) is refused.

**ArrangeResult** (`format: "resourcegraph.arrange-result"`, `version: 2`): `action`, `requestId`, `runId`, `status`
(`queued`, `running`, `ready`, `failed`, `cleaned-up`, `destroyed`), `arrangement` (id, name, revision), `startedAt`,
`endedAt`, `handles`, `resources`, `errors` and, in a file, the run's `events`. Every resource has its final `name`, its
`externalId` (the id the test API gave it), `kind`, `action` (`created`, `reused` with `via` `lookup` or `skip`,
`deleted`, `failed`), the blueprint `node` it came from, its `handle` and `index`, `reuse` and `cleanup`. `handles`
holds the same resources under their handles: `result.handles.users.reporter[0].externalId` (a destroy hands nothing
over: `{}`).

**Destroy order.** Deepest first, one wave at a time: by the blueprint's waves in reverse when the arrangement is known,
else by `needs` (what belongs to something goes before it), else by kind: cases and actors, then permissions and
memberships, then case types, teams, groups and users. Every resource starts as `done` in the event log and goes to
`deleting`, then `deleted`; a failed delete stays `failed` and visible.

**Names are unique per run.** Names come from the patterns deterministically. In a request, a per-test item gets the
run tag (six characters from the request id: `LR-001-k3x9q2`) and a shared item the pipeline (`user-01-482`), unless its
pattern places `{run}`, `{pipeline}`, `{suite}` or `{test}` itself or is made from its parent's name (`{parent}
reporter`). So arrange runs at the same time in one test environment never make two items with the same name.

**In the event format** the run reports every settled item, which is how a result is rebuilt from events:

| `event` | Fields | Meaning |
| --- | --- | --- |
| `arrange.item` (**v2**) | `key`, `node`, `kind`, `name`, `externalId`?, `action` (`created`, `reused`, `failed`, `deleted`), `via`? (`lookup`, `skip`) | One item of an arrange run is settled, with its final name and external id; a skipped item has no call, so this is the only trace of it |

## Typed graphs from C#, version 3

For a calling system with classes of its own. Version 2 describes a *blueprint* (so many of this, named like that);
version 3 is the finished graph: one entry per resource, with the caller's own class as `spec`. Version 2 stays for
blueprints and the JavaScript runner. The C# side, with examples, is in [dotnet/README.md](dotnet/README.md); the JSON
is for any language: [request](public/schemas/arrange-request.v3.json), [result](public/schemas/arrange-result.v3.json),
checked in `src/core/arrange/typed.ts`.

```json
{ "format": "resourcegraph.arrange-request", "version": 3, "action": "arrange",
  "requestId": "req-typed-1", "environment": "test-03", "scope": { "pipeline": "482" },
  "graph": { "resources": [
    { "key": "support", "kind": "userGroup", "spec": { "name": "Support" } },
    { "key": "anna", "kind": "user", "needs": ["support"],
      "spec": { "active": true, "userGroups": [{ "$ref": "support" }] } } ] } }
```

- A link is `{ "$ref": "<key>" }` anywhere in a `spec`; every linked key is in `needs` too.
- The result has per resource its `status` (`created`, `deleted`, `failed`, `skipped`), `name`, `externalId` and `set`: only
  the values the arranger decided. The caller already has the rest.
- A password or token is in `secrets`, only in the answer the caller collects with its claim. The site drops the values
  when it opens a result file, so they never reach a saved run.
- To destroy: `target` with the `runId`, or with the `resources` (`key`, `kind`, `needs`, `set`).

The site opens both as files: a request runs simulated, a result shows what was handed over.

## Recording a real script

[`recorder/recorder.ts`](recorder/recorder.ts) times the calls of a real script and writes the format above. It has no
dependencies and is built into one file, [`public/recorder.mjs`](public/recorder.mjs) (`npm run recorder`), which the
site also serves at <https://resourcegraph.sjoerdvanloon.nl/recorder.mjs>. Copy it next to your script:

```js
import { createRecorder } from "./recorder.mjs";

const rec = createRecorder({ run: "seed 12 Dec", file: "seed.ndjson", serve: 5299, concurrency: 8, retries: 2 });
await rec.step("Users", "createUser", (s) =>
  Promise.all(people.map((p) => s.create("User", p.id, () => api.createUser(p)))),
);
await rec.step("Groups", "createGroup", async (s) => {
  await s.create("Group", "g1", () => api.createGroup("Support"));
  await s.step("Groups", "addMembers", (m) =>
    m.batch("Membership", ["u1>g1", "u2>g1"], () => api.addMembers("g1", ["u1", "u2"]), { dependsOn: ["u1", "u2", "g1"], parent: "g1" }),
  );
});
await rec.close();
```

- `create(kind, id, fn, { dependsOn, parent, label, operation, collection, attrs, retries })` records the resource as asked
  for, waits until everything in `dependsOn` is created (a failed dependency marks it failed without a call and throws
  `DependencyFailedError`), waits for a free slot when `concurrency` is set, then runs and times `fn`, with retries.
  It returns what `fn` returns. Dependencies must have been passed to `create` before, though they may still be
  running. `batch(kind, ids, fn, options)` is one call that creates several resources.
- `step(collection, operation, fn)` groups the calls made through its scope (`s.create`, `s.batch`, `s.step`): they
  get the step's `operation` and `collection` and its id, and steps nest. Calls made on `rec` directly have no step.
- `file` writes every line as it happens (synchronously, so a crash keeps what was recorded). `serve` starts a server
  on `127.0.0.1` with the events as server-sent events at `/events`: open the Live tab, connect to
  `http://127.0.0.1:5299/events`, and the graph builds up while the script runs. A browser that connects late gets
  everything so far first. `close()` ends the stream; the Live tab then saves the run. Or import the file in the Runs
  tab afterwards. `write: (line) => …` gets each line, for other runtimes.

Tested in `tests/recorder.test.ts` against a made-up API in Node. Any language can write the format: one JSON object
per line, with the events in the order they happen. A minimal C# version:

```csharp
using System.Diagnostics;
using System.Globalization;
using System.Text.Json;

sealed class Recorder(string path, string run)
{
    readonly StreamWriter _out = new(path) { AutoFlush = true };
    readonly long _t0 = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    readonly Stopwatch _clock = Stopwatch.StartNew();
    readonly object _lock = new();
    int _calls;

    void Emit(object e)
    {
        var json = JsonSerializer.Serialize(e, new JsonSerializerOptions { DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull });
        var ts = _t0 + _clock.Elapsed.TotalMilliseconds;
        lock (_lock) _out.WriteLine($"{{\"v\":2,\"ts\":{ts.ToString("F3", CultureInfo.InvariantCulture)},{json[1..]}");
    }

    public void Start() => Emit(new { @event = "run.info", name = run, source = "recorded" });

    public async Task<T> Create<T>(string kind, string id, Func<Task<T>> fn, string? operation = null, string? collection = null)
    {
        Emit(new { @event = "resource.discovered", id, type = kind });
        Emit(new { @event = "resource.ready", id });
        var call = $"c{Interlocked.Increment(ref _calls)}";
        Emit(new { @event = "call.started", call, resource = id, operation, collection });
        try { var result = await fn(); Emit(new { @event = "call.succeeded", call }); return result; }
        catch (Exception ex) { Emit(new { @event = "call.failed", call, error = ex.Message }); throw; }
    }
}
```

Dependencies are an `edge.added` with `"kind":"depends"` from the resource to what it needs, written before its
`resource.ready`; steps are `step.started` / `step.ended` around their calls, with `step` on each call.

## Arranging for real tests: the runner

`runArrangement(request, adapters, options)` arranges an [ArrangeRequest](#arrange-request-and-result-version-1)
against your real test API and returns an ArrangeResult with the final names and external ids. It plans the request
exactly like the site (waves, batches, start per item, names unique per run), calls your adapters through the recorder
(so retries, concurrency and the event log come for free) and reports every item as an `arrange.item` event. It has no
DOM, no browser APIs and no dependencies; the same code will run in the later service's workers. Source:
[`recorder/arrange.ts`](recorder/arrange.ts). For plain JavaScript, download
[`/arrange.mjs`](public/arrange.mjs), [`/arrange-contract.mjs`](public/arrange-contract.mjs),
[`/arrange-blueprint.mjs`](public/arrange-blueprint.mjs) and [`/recorder.mjs`](public/recorder.mjs) into one folder.

An adapter per kind says how it is made: `create(item)` returns the new id; optional `createMany(items)` for a node with
a batch size, `findByName(name, item)` for items shared per suite or pipeline (found means reused, not made again) and
`delete(id, item)` for teardown. Each `item` is plain data: `key`, `node`, `kind`, final `name`, `index`, the node's
`attrs`, and `needs`, the items it belongs to with their ids (the group of a membership, the case of an actor).

```ts
import { readFileSync } from "node:fs";
import { runArrangement, type Adapters } from "./arrange.ts"; // recorder/arrange.ts; ./arrange.mjs in plain JavaScript

const api = (path: string, body?: unknown) =>
  fetch(`${process.env.TEST_API_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${process.env.TEST_API_TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then((r) => r.json());

const adapters: Adapters = {
  User: {
    create: (u) => api("/users", { name: u.name }),                         // returns { id }
    findByName: (name) => api(`/users?name=${encodeURIComponent(name)}`).then((l) => l[0]),
    delete: (id) => fetch(`${process.env.TEST_API_URL}/users/${id}`, { method: "DELETE" }).then(() => {}),
  },
  Membership: {
    create: (m) => api(`/groups/${m.needs.find((n) => n.kind === "Group")!.id}/members`, { user: m.name }),
  },
  // ... one per kind in the blueprint
};

// The site's Export gives the library file; the request is what your pipeline sends.
const library = JSON.parse(readFileSync("resourcegraph-arrangements.json", "utf8"));
const run = await runArrangement(
  { format: "resourcegraph.arrange-request", version: 1, requestId: `ci-${process.env.BUILD_ID}-case-handling`,
    arrangement: { ref: { id: "leave-request-team" } }, scope: { pipeline: process.env.BUILD_ID!, suite: "Case handling" },
    environment: "test-03", options: { concurrency: 8, retries: 2 } },
  adapters,
  { library, file: "arrange.ndjson" },           // or serve: 5299 to watch it live in the site's Live tab
);
if (run.result.status !== "ready") throw new Error(run.result.errors.map((e) => e.message).join("\n"));
const env = run.result.handles as any;           // env.users.reporter[0].name, .externalId
// ... the tests; report each with run.testEnded("opens a leave request", "passed", "user-01-482")
await run.teardown();                            // deletes what the blueprint marks "delete"; reused items stay
```

Save `{ ...run.result, events: run.events }` as a JSON file and open it on Runs (Open a file) to see the run and what was
handed over. Options: `library` (arrangements and blocks a `ref` can name), `known` (an earlier result's resources in
the same pipeline, so "If it exists: skip" needs no call), `runId`, `previous` (for a destroy with `target.runId`: that
run's result), and the recorder's `file`, `serve`, `write`, `now`. A destroy request calls each kind's `delete`.

**From C#**: use the package and the worker in [`dotnet/`](dotnet/README.md), which work with typed classes instead of
adapters per kind.

## Choices

- **sigma.js 4 + graphology** for the drawing: WebGL, so 5,000–20,000 nodes and their edges stay smooth, and changes
  are applied per frame instead of redrawing. Cytoscape.js draws on a canvas and slows down well before that.
- **An incremental layout of its own** (`src/core/layout.ts`) instead of a force layout: each resource gets its place
  once, when it is discovered, near its parent, and never moves. A force layout would keep the whole picture moving
  while thousands of nodes arrive. The placement is deterministic, so replay and scrubbing show the same picture.
- **No Vue**: plain TypeScript with SjoerdUi's custom elements for the controls; the core (`src/core/`) has no DOM and
  is tested on Node.
