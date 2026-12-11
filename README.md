# Resource Graph

Watch a graph of resources build up live while many asynchronous calls discover them. A call resolves a resource; a
resource can have children and dependencies, which start further calls. Resources are coloured by state (pending,
in progress, done, failed), and the page keeps live counters: calls in flight, done and failed, retries, throughput
and the critical chain.

Live at **https://resourcegraph.sjoerdvanloon.nl** (also `https://resourcegraphv1.vercel.app`). A static site: no
server, no accounts, nothing leaves your browser.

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

- **Simulate**: four built-in scenarios with knobs for speed, concurrency, failure rate and retries. **Case
  management** is a creation script: users, groups and teams, memberships (a user in a group or team), permissions (a
  group, team or user gets a role on a case type) and cases (with a subject, a reporter and a handler). Each resource
  waits until what it needs is created; latency is set per kind with jitter, and users, memberships, permissions and
  cases can be created in batches. The discovery scenarios (cloud deployment, web crawler, package resolver) add
  latency, fan-out and the maximum number of nodes (up to 20,000). The same seed and knobs give the same run. "Run at
  once" skips the waiting.
- **Replay**: paste or upload an NDJSON log, or load the sample (`public/examples/sample.ndjson`), then play it at
  ×0.25 to ×100, pause, and scrub back and forth on the timeline. "Replay the current graph" replays whatever was just
  built; "Download log" saves it.
- **Live**: type a WebSocket (`ws://`, `wss://`) or server-sent events (`http://`, `https://`) address. The browser
  connects directly, so the stream must allow this page's origin (CORS for SSE). Each message is one event, a JSON
  array of events or several NDJSON lines.
- **Console**: `window.resourceGraph` (`emit`, `discover`, `start`, `succeed`, `fail`, `retry`, `edge`, `state`,
  `simulate`, `stats`, `log`, `clear`; `resourceGraph.help()` lists them). Examples at
  [/console-examples.html](public/console-examples.html).

## Views

- **Large graph**: every resource placed once near its parent (WebGL, smooth up to 20,000 nodes), for the shape of a
  big run.
- **Hierarchy**: the same resources in layers from left to right, one layer per kind in order of creation: users →
  groups and teams → case types → cases. Kinds that only join two others (memberships, permissions) are drawn as
  edges coloured by their state; click one for its details. Cases connect back to their reporter and handler. A tall
  layer wraps into columns, labels show once the rows are far enough apart (zoom in for them on big runs), and any kind
  can be collapsed into one node with a count. The layout is recomputed a few times a second while a run builds up.

## Event format, version 2

One JSON object per event. `event` says what happened; `ts` is milliseconds (a Unix epoch time or any clock that only
moves forward; an ISO date string is accepted too, and a missing `ts` means "now"). `v` (1 or 2) is optional; writers
write `"v":2`. Ids are strings (numbers are turned into strings). Unknown fields are ignored. Version 2 adds the rows
marked **v2**; a version-1 log is a valid version-2 log without them.

| `event` | Fields | Meaning |
| --- | --- | --- |
| `call.started` | `call`, `resource`?, `resources`? (**v2**), `parent`?, `label`? | A call started (it got a slot). `resource` is what it resolves; a batch call lists every resource it creates in `resources`; `parent` is the resource whose work started it |
| `resource.ready` (**v2**) | `id` | The resource's dependencies are done; from now on it only waits for a slot |
| `run.info` (**v2**) | `name`?, `source`? (`simulated`, `replayed`, `live`, `recorded`), `concurrency`? | Describes the run; `concurrency` is the limit it ran with, used when the timing views reschedule it |
| `call.succeeded` | `call` | The call finished well |
| `call.failed` | `call`, `error`? | The call gave up |
| `call.retried` | `call`, `attempt`? (≥ 2), `error`? | The current attempt failed and a new one starts now |
| `resource.discovered` | `id`, `type`, `label`?, `parent`?, `via`? | A resource became known. `parent` makes it a child in the discovery tree; `via` is the call that found it |
| `edge.added` | `from`, `to`, `kind`? (`child` or `depends`, default `child`) | An extra edge. `depends`: `from` needs `to` |
| `resource.state` | `id`, `state` (`pending`, `in_progress`, `done`, `failed`) | Sets the state directly; from then on calls no longer change it |

```
{"v":2,"event":"run.info","ts":1765443600000,"name":"seed 12 Dec","source":"recorded","concurrency":4}
{"v":2,"event":"resource.discovered","ts":1765443600000,"id":"api","type":"API"}
{"v":2,"event":"resource.ready","ts":1765443600000,"id":"api"}
{"v":2,"event":"call.started","ts":1765443600005,"call":"c1","resource":"api","label":"GET /api"}
{"v":2,"event":"call.retried","ts":1765443600300,"call":"c1","attempt":2,"error":"timeout"}
{"v":2,"event":"call.succeeded","ts":1765443600650,"call":"c1"}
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

The **critical chain** is the path from the root to the resource whose call finished last: in a discovery graph each
child's call starts after its parent's ended, so that path decided when everything was done.

## Choices

- **sigma.js 4 + graphology** for the drawing: WebGL, so 5,000–20,000 nodes and their edges stay smooth, and changes
  are applied per frame instead of redrawing. Cytoscape.js draws on a canvas and slows down well before that.
- **An incremental layout of its own** (`src/core/layout.ts`) instead of a force layout: each resource gets its place
  once, when it is discovered, near its parent, and never moves. A force layout would keep the whole picture moving
  while thousands of nodes arrive. The placement is deterministic, so replay and scrubbing show the same picture.
- **No Vue**: plain TypeScript with SjoerdUi's custom elements for the controls; the core (`src/core/`) has no DOM and
  is tested on Node.
