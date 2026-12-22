# AGENTS.md — Resource Graph

"Test data arranged and destroyed, live". The priority, in this order:

1. **Receive** a graph of resources from another system (a request, `action` arrange or destroy: contract version 3 for
   the caller's typed classes, version 2 for a blueprint).
2. **Arrange or destroy** it in the background (the C# worker in `dotnet/`, on the same computer as the caller; the
   headless JavaScript runner with adapters; simulated in the site).
3. **Visualise** it live: the async calls in flight, the graph building up or coming down, each node's state, retries
   and failures, and the final names and ids handed over.

Authoring blueprints in the site comes **later**: its pages (Arrangements, Blueprint, Insights) stay, with their code
and tests, behind the "Later: authoring" entry; don't move them back into the main navigation or build on them before
the three above are solid. Successor of the owner's Vue prototype
[resource_state_vis](https://github.com/sjoerdvanloon/resource_state_vis) (`rmv/`, commit `efa198e`), which stays
untouched. The site is public and static; only the online worker's runs need a sign-in, through a small server part.

## Runs (home) and one run

- Navigation (`src/ui/arrange/app.ts`): `sj-tabs#page-tabs` has **Runs** and **Later: authoring**; the latter shows
  `#authoring-nav` with `sj-tabs#authoring-tabs` (Arrangements, Blueprint, Insights). Hashes: `#runs` (the list, the
  default), `#runs/<run id>`, `#runs/live`, `#arrangements`, `#blueprint`, `#insights`.
- The list (`runs-home.ts` in `#runs-home`): the ways in (Simulate a request, Open a file, Live), "Running now" (from
  `deps.current()`, refreshed by `tick()` from main.ts's UI loop), and the received runs with action, source, status,
  started, duration and resources (`src/core/arrange/requests.ts`: `actionOf`, `runSourceLabel`, `runStatus`), each
  with Delete (`ArrangeApp.deleteRun`: asks, removes it from the RunStore, `runsChanged`).
- One run (`#run-view`): the head (`run-page.ts` in `#run-head`: back, name, action and status badges, live progress,
  Destroy this run / Destroyed by a later run, Download the result, Delete this run), then main.ts's run tools with the **live graph
  first** (views Graph, Hierarchy, Steps, Waterfall, Timing (dev), Handed over (`run-page.ts` in `#handed-view`), Trend
  (`InsightsPage.renderTrend` in `#trend-view`), Instances and Saved runs (dev)). The run bar shows only in the step
  views. The side panel: Playback, Live, Script (dev: the generic scenario simulator).
- Receiving (`ArrangeApp.receive`): an arrange request is planned (`planRequest`) and simulated; a destroy request is
  planned (`planDestroy`, finding `target.runId` among the saved runs) and simulated (`simulateDestroy` from the
  arrange run's events, so what it reused stays). The run is saved and played from the start in real time
  (`deps.openRun(id, true)`); opening one from the list shows it at its end. A destroy also removes what it deleted
  from the simulated environment. Destroy runs are saved runs with `scenario: "destroy:<arrangement id>"`.
- Opening a file (`ArrangeApp.openFile`): a request is received; a result is saved as a run (`eventsFromResult`
  makes a graph when it has no events); anything else goes through `parseRunFile` (a saved run or NDJSON).
- Simple mode applies everywhere: dev-only views and source tabs are hidden, simple sentences shown.

## Typed graphs: contract version 3 and `dotnet/`

- What the owner asked for: the sender and the worker share typed C# classes. A spec goes out, the arranger makes the
  real thing and returns only what `[ArrangeSets]` marks, and the sender's library completes the final objects, links
  between them included. The code that makes things runs in a **C# worker** (the owner's choice). How to use it is in
  `dotnet/README.md`; keep that file in step with the code.
- `src/core/arrange/typed.ts` is the site's side: types, schemas, `parseTypedRequest` and `parseTypedResult` (drops the
  values in `secrets`), `simulateTyped`, `typedDestroyPlan`, `eventsFromTypedResult`. `ArrangeApp.openFile` uses it for
  version 3 files.
- `dotnet/src/ResourceGraph.Arranging` (shared, no dependencies): `ResourceMap.cs` decides how each property of a final
  class is filled and refuses a class that cannot work; `Wire.cs` is the JSON and its checks; `Arranged.cs` completes the
  objects. `dotnet/src/ResourceGraph.Arranging.Worker`: `ArrangeRunner.cs` (the order, slots, retries, events),
  `ArrangeRun.cs` (state, the claim, cleaning secrets out of texts), `Arranging.cs` (set-up, endpoints, the queue).
- `dotnet/src/ResourceGraph.Arranging.Postgres` is the one `IRunStore` (`RunStore.cs` in the worker): the schema
  `arrange`, made at start. A change to a table needs a step in `Schema` that also works on an existing database, and a
  higher `SchemaVersion`: a database that has the version is not touched, because changing tables next to a worker that
  is still saving can deadlock. Queries use the tables in the order `runs`, `run_resources`, `run_events`. Without a store the worker keeps its runs in memory.
- Two workers may share a database for a while (a deploy starts the new one first). An unfinished run belongs to the
  worker that has it in memory until `runs.held_until` (`ArrangingOptions.Lease`, renewed by `KeepAsync`); after that
  `TakeOverAsync` lets another one end it, and `SaveAsync` tells the first one, which then makes nothing more. Keep
  nothing in a database session (no session locks, no LISTEN) and don't query on a timer while there are no runs: Neon
  sleeps after 5 idle minutes and drops both.
- The site lists a worker's saved runs (`src/ui/arrange/worker-runs.ts`, pure part in `src/core/arrange/worker.ts`) and
  opens one through its event stream. It is kept in the browser as `worker-<run id>`, so opening it again adds no copy. A
  link only fills in an address; the page connects by itself only to a run the person chose in that list.
- The online worker's runs (`src/ui/session.ts`): a signed-in page gets a key that only reads, for an hour, from
  `POST /api/worker-key`. It stays in the page's memory, and `Session.headers` gives it to the online worker's own
  origin only: never store it, put it in an address or send it elsewhere. `EventSource` cannot send a header, so
  `live.ts` reads that stream with `fetch` (`src/core/sse.ts`) and goes on with `Last-Event-ID` after a lost connection.
- A destroy never changes the arrange run it takes down: `runs.destroys` on the destroy points at it, and the list
  (`RunSummary.StillThere`, `DestroyedBy`) is counted from that. `destroys` is empty when the worker cannot tell.
- `tests/fixtures/typed-request.v3.json` is read by both test suites: a change to the JSON must pass both
  (`npm run check` and `npm run check:dotnet`), and after release is a new version.
- Rules that must keep holding, each with a test in `WorkerTests.cs`: a password reaches only the caller with the claim,
  once, and never an event, a log, a plain GET or the site; only `ArrangeRetryException` is retried; nothing is made
  before the whole request is checked; without keys only this computer may call, by address and by host name.
- `src/core/arrange/openapi.ts` is the contract of the worker's API, on the site as `/schemas/arrange-openapi.v3.json`. A change to
  an endpoint or an answer in `Arranging.cs` goes in there too, then `npm run schemas` and `npm run blueprint:export`.
- `ArrangeKeys.cs` checks keys in AppKeys' format (`RequireKeys`): a new endpoint under `/api/arrange` needs a key by
  itself, and asks for a right with `Missing(…)` when it changes something. Never log a key or put one in an address.
- And in `PostgresTests.cs`: a resource is on record before its arranger is called; when that save fails it is not
  called; no password is in the database; a run whose worker is gone is ended, never continued; one whose worker is still there
  is left alone; `CleanAsync` never deletes a run whose resources are still there.

## Arrange and authoring (later)

- Vocabulary in the UI (English): arrangement, blueprint, block, arrange run, wave, step, handle; reuse "Per test /
  Per suite / Per pipeline"; if it exists "reuse by name / skip / make new"; after the tests "keep / delete". Status is
  always a badge plus a word (Healthy, Flaky · 3 of 10, Slow, Failed, Not run yet; Reused, Created, Retried, Failed).
- Authoring pages (behind "Later: authoring"): Insights (`insights-page.ts`: the pipeline chart from
  `pipelineSeries` with a table view, `flakySteps` over every saved arrange run, `suggestions` with a detail panel and
  Open in blueprint; "See why" on Arrangements opens it), Arrangements (`arrangements-page.ts`; "Latest run" and
  "Arrange now" open the run view) and Blueprint (`blueprint-page.ts`). The handover model is
  `src/core/arrange/summary.ts` (`runView`, pure, from a run's events).
- A run from a request leaves `settings.pipeline` out (the request's pipeline is the caller's label), so it stays out of
  the pipeline series. An opened result with events is saved as a run too (`source: "recorded"`).
- Blueprint editing is `src/core/arrange/edit.ts` (pure): `treeRows` shows a block's own items under the node that uses
  it; editing one of those changes the block (and notes the change in every arrangement that uses it); items the
  arrangement adds under a block reference stay its own. The first change after a run raises the revision (an Insights
  marker); later changes join that revision's note. `estimate.ts` gives the expected time: the newest run replayed with
  the blueprint as it is now.
- The simulated test environment for Arrange now is localStorage `resourcegraph.arrange.env` (pipeline number and the
  shared items kept per suite and pipeline); New pipeline empties it.
- Arrangements and blocks live behind `ArrangeStore` (`src/core/arrange/store.ts`; `MemoryArrangeStore`, and
  `IndexedDbArrangeStore` in `src/ui/arrange-store-idb.ts`, database `resourcegraph-arrange`), which starts with the
  examples. A PostgreSQL-backed store would implement the same interface.
- Arrange runs are ordinary saved runs in the RunStore: `scenario` is `arrange:<arrangement id>`, `settings` holds
  `revision`, `concurrency`, `pipeline`, `tests`, `testsFailed` (`src/core/arrange/history.ts`). A first visit gets a
  simulated history of ten pipelines (`seedHistory`, `shouldSeed`; localStorage `resourcegraph.arrange.seeded`, the
  date it was made or `off`). `?noseed` in the address turns it off for that browser; "Remove the simulated runs" on
  the list deletes the simulated pipeline runs (`isSimulatedHistory`: simulated, an arrangement and a pipeline) and
  turns it off too.
- Import and export: one JSON file `{ format: "resourcegraph.arrange", version: 1, arrangements, blocks }`
  (`parseArrangeFile` checks untrusted input and trims every string).
- The request/result contract with a calling system is `contract.ts` (version 2 with `action` arrange or destroy; version 1 is still read as arrange; JSON Schemas in `public/schemas/`,
  written by `npm run schemas`). A change to it is a new version, never an edit of a published version. Names are deterministic;
  with a request's `Naming` they are unique per run (`uniqueName`: per-test items get the run tag, shared items the
  pipeline). Every arrange run reports each settled item as an `arrange.item` event (final name, external id, action),
  so a result can always be rebuilt from the events (`resultFromEvents`).
- Insights (`src/core/arrange/insights.ts`) never guesses: every suggestion's saving is a replay of the newest recorded
  runs (exact recorded call times) without the change minus with it. Flaky steps are nodes whose calls were retried or
  failed, with the most common error.
- Examples use the case-management test API and made-up names only (`user-01`, `Team Support`, `LR-001`).

## The server part

`server/` is one Vercel function behind `/api/*`, and the same code inside `npm run dev` (`vite.config.ts`). It stays
small: `app.ts` (the routes), `auth.ts` (SignInKit: the central sign-in online, the developer sign-in locally),
`worker-keys.ts` (AppKeys), `database.ts` (the role `arrange_site`, which manages keys and cannot read a run),
`admin.ts` (the sections of `/admin`) and `modules.ts` (ErrorLog, FeedbackKit, HealthKit and BlueprintKit).
`scripts/build-vercel.mjs` puts it with `dist/` into `.vercel/output`.

To sign in locally, put this in `.env.local` (git-ignored): `SIGNIN_DEV=on`, `ARRANGE_URL` (a worker started with
`ARRANGE_REQUIRE_KEYS=on`) and `ARRANGE_SITE_DATABASE_URL` (its database; any role that may write
`arrange.app_keys`). Without them the site works and shows no sign-in.

`/admin` is a page of its own (`admin.html`, `src/admin.ts`) with AdminKit's shell: **Keys** (AppKeys), **System** (health
checks and building blocks), **Errors** (ErrorLog) and, once FeedbackKit is set up, **Feedback**. The page is static and
holds no data; everything it shows comes from `/api/admin/*`, behind the sign-in. Whoever may sign in is an administrator.
The keys the browser gets for itself ("Viewing on the site") are left out of the list.

- A new route goes in `ROUTES` in `server/modules.ts`. Register ErrorLog's policy again after the deploy
  (`npm run errorlog:policy` prints it), also after a new version in `package.json`: the release name has it.
- After a change to what the site is built from, or to a route of the site or the worker: `npm run blueprint:export`, and commit `blueprint.json` and `interfaces.json`.

Rules, with tests in `tests/server.test.ts` and `tests/admin.test.ts`: no key without a sign-in or for another site; the key only reads; the
developer sign-in never counts on a hosting platform; `/api/health` asks no database, so that can sleep.

## Commands

| Command | What |
| --- | --- |
| `npm run dev` | Vite dev server on http://localhost:5291 (`.claude/launch.json`: `resourcegraph-dev`) |
| `npm test` | Node's test runner on `tests/**/*.test.ts` (Node ≥ 22.18 strips types itself) |
| `npm run check` | The gate: typecheck, lint, tests (fails on skipped or todo tests), settings check, build |
| `npm run worker` | The sample C# worker with a local PostgreSQL (`scripts/dotnet.mjs`, `compose.yaml`; needs Docker Desktop) |
| `npm run check:dotnet` | The C# tests (.NET 10 SDK and Docker Desktop; each database test makes and drops a database of its own). Not part of `npm run check`, which also has to run without .NET: run both when the contract or `dotnet/` changes |
| `npm run build` | `dist/` with `dist/version.json`, and `.vercel/output` (the site and its function) |
| `npm run sample` | Rewrites `public/examples/sample.ndjson`; `tests/sample.test.ts` fails when it is out of date |
| `npm run recorder` | Builds `public/recorder.mjs`, `arrange.mjs`, `arrange-contract.mjs` and `arrange-blueprint.mjs` (`MODULES` in `scripts/build-recorder.mjs`); `tests/recorder.test.ts` and `tests/arrange-runner.test.ts` fail when they are out of date |
| `npm run errorlog:policy` | Prints what ErrorLog may expect from this release: routes, codes and the release name |
| `npm run blueprint:export` | Writes `blueprint.json`, what the site is built from, and `interfaces.json`, the routes of the site and the worker; `tests/admin.test.ts` fails when one is out of date |
| `npm run schemas` | Writes the v2 schemas in `public/schemas/` from `contract.ts` and the v3 ones from `typed.ts`, and the worker's OpenAPI contract from `openapi.ts` (the v1 files stay as published); `tests/arrange-contract.test.ts` fails when they are out of date |

GitHub Actions is off for the owner's repos: `npm run check` is the gate. `.github/workflows/secrets.yml` (gitleaks)
and `.github/dependabot.yml` are there for when Actions is back on.

In the browser console: `resourceGraph.help()`; `window.resourceGraphDebug` holds the store and the view.

## Architecture

The rules and the drawing are separate: `src/core/` is pure TypeScript without the DOM and is tested on Node.
Shared modules and practices: see [ArchitectureV1](https://github.com/sjoerdvanloon/ArchitectureV1).

- `src/core/events.ts` — the event format, version 2 (documented in README.md; version 1 is still read), and
  `parseEvent` for untrusted input.
- `src/core/store.ts` — `GraphStore`: folds events into resources, calls (with attempts) and edges; keeps the counters
  (by state, by type, in flight, peak, retries), throughput over a window, the critical and the longest chain, and
  `takeChanges()` so the view only touches what changed. Keeps every event in `log` for download and replay.
- `src/core/layout.ts` — incremental, deterministic placement: a node's position is fixed when it is discovered (roots
  on a golden-angle spiral, a root's children by the golden angle, deeper children in a cone away from the grandparent).
- `src/core/layered.ts` — the hierarchy layout: link kinds (resources that only join two others) become edges, kinds
  get layers by the longest path in the graph of kinds, nodes are ordered by their neighbours' height, tall layers wrap
  into columns that suit the screen's aspect, and collapsed kinds merge into one node with a count.
- `src/core/timing.ts` — calls as tasks (queued, ready, start, end, predecessors, lag), the critical path, per-kind
  statistics, `reschedule` (list scheduling of the recorded DAG with a concurrency limit) and `impact` (each kind and
  the longest critical calls X% faster, ranked by time saved). The README's "Where speeding up helps most" states the
  model and its limits; keep them in step.
- `src/core/replay.ts` — playback on the log's own clock: speed, seek, rewind; going back means rebuilding.
- `src/core/ndjson.ts` — NDJSON and live-message parsing (bad lines reported by number) and `toNdjson`.
- `src/core/sim/` — `engine.ts` is a discrete-event simulation (queue, concurrency limit, latency, failure, retries with
  backoff, waiting for dependencies, batch calls) that emits ordinary events; `case-management.ts` is the creation
  script (users, groups, teams, memberships, permissions, case types, cases, actors); `scenarios.ts` has the discovery
  scenarios (cloud deployment, web crawler, package resolver). Each scenario maps its kinds to steps (`steps`:
  collection and operation); the engine emits a step when its first resource is asked for and ends it when nothing of
  it is left (or with the run, for discovery), and calls carry `operation`, `collection`, `step` and `attrs`.
- `src/core/steps.ts` — the steps model: calls per step (collection + operation; logs without steps fall back to
  "create <kind>" in collection <kind>), split per attribute value when grouped by one, step edges from the instances'
  dependencies, waves, columns, and `stepImpacts` (each step 50% faster, rescheduled) and `stepTotals` for other runs.
- `src/core/arrange/` — the Arrange model (see "Arrange" below). `blueprint.ts` has **no imports** (the runner for test
  repos is built from it): the `resourcegraph.arrange` file format (version 1), `resolve` (blocks filled in, defaults,
  the tree flattened, validation as sentences, waves), `expand` (items with names from patterns, matched to what they
  belong to), `decide` (create, look up or skip, from reuse and if-exists), `buildHandles` and `codeSample`.
  `simulate.ts` turns a blueprint into a scenario for the engine (one step per node: type and operation are the node
  id, the label is the node's label; call attrs `node`, `wave`, `action`, `kind`), keeps the simulated environment per
  pipeline and suite, reports believable tests (`test.ended`), and replays a recorded run exactly (`exact` scenarios:
  no spread, no slow tail). `examples.ts` holds the case-management examples and the simulated history. `destroy.ts`
  (`simulateDestroy`) simulates a destroy run: it starts from the arrange run's graph (every resource `done`) and
  deletes in `planDestroy`'s waves with slots, latency per kind, failures and retries (deleting, then deleted).
- `src/core/api.ts` — `window.resourceGraph` and the prototype's `window.ResourceManager` names, as pure functions.
- `src/ui/graph-view.ts` — sigma.js 4 on graphology. A fixed custom bounding box (doubled when outgrown, with the camera
  corrected) keeps the picture from rescaling; "Follow" refits the camera as the graph grows and turns off when the
  person zooms or drags. Sizes are in screen pixels and shrink as the node count grows.
- `src/ui/hierarchy-view.ts` — a second sigma.js view on its own graph, drawn from `layeredLayout` (diffed, so only
  what changed is touched) at most every 300 ms while the hierarchy tab is shown; labels appear once rows are 14 px
  apart; link edges are clickable.
- `src/ui/waterfall.ts` (a canvas that paints only the rows in view, sized by `src/core/canvas-fit.ts` to the box's
  exact size rounded down: a canvas sized to the rounded `clientHeight` can overflow by half a pixel, and the scrollbar
  that shows then makes the view shake) and `src/ui/timing-panel.ts` (the timing tab's
  tables); `main.ts` recomputes the timeline at most once a second and the impact only while the timing tab is open.
- `src/ui/steps-view.ts` — the steps view (columns of step cards, tags for what a step needs and what waits on it), the
  step details (tiles, impact, the step in every run, slowest calls) and the instances list. `main.ts` keeps the step
  model per timeline version and grouping, works out the impacts at most every 2.5 s, loads other runs' `stepTotals`
  in the background (cached per run and grouping), and draws the run bar and its sentence. Simple mode is a body class
  (`simple`): `.dev-only` hides, `.simple-only` shows; JavaScript only changes words and forces the collection
  grouping. Keep both modes in step when adding a number.
- `src/ui/details.ts` (node details, calls and attempts on a timeline), `src/ui/live.ts` (WebSocket / SSE),
  `src/main.ts` (wiring, frame loop, panels), `src/style.css`.
- `recorder/recorder.ts` — the recorder for real scripts (no dependencies, no imports from `src/`): `create`, `batch`,
  nested `step`s, a concurrency limit, retries, file output and a server-sent-events server for the Live tab. Built
  into `public/recorder.mjs` by `scripts/build-recorder.mjs` (Node strips the types). `GraphStore.steps` holds the
  steps (`step.started` / `step.ended`); calls carry `operation`, `collection` and `step`. `record(event)` adds an
  event of the caller's own; `info` adds fields to `run.info`.
- `recorder/arrange.ts` — the headless arrange runner: `runArrangement(request, adapters, options)` plans with
  `contract.ts`/`blueprint.ts`, calls the adapters per kind (`create`, `createMany`, `findByName`, `delete`) through the
  recorder, one step per node and one call per item or batch (`attrs` node, kind, wave, like the simulator), reports
  each item as `arrange.item` and returns `{ result, events, testEnded, teardown, close }`. No DOM, no browser APIs,
  no dependencies: the later service's workers run it unchanged. The build rewrites its imports to the built files.
  A destroy request (`action: "destroy"`) goes to `runDestroy`: it plans with `planDestroy` (`options.previous` finds
  the earlier run's result for `target.runId`), calls each kind's `delete` deepest first, wave by wave, with
  `action: "delete"` on the recorder's calls, and reports each item as `deleted` or `failed`.
  `tests/arrange-runner.test.ts` runs it against a simulated API that refuses duplicate names.
- `src/core/runs.ts` (run format, `RunStore`, `MemoryRunStore`, import/export, `compareRuns`),
  `src/ui/run-store-idb.ts` (`IndexedDbRunStore`) and `src/ui/runs-panel.ts` (the Runs tab: the steps × runs matrix
  from `stepTotals(events, "collection", true)`, the list, and A and B in detail).

## Runs and storage

A run is `StoredRun`: `id`, `name`, `createdAt`, `source` (`simulated`, `replayed`, `live`, `recorded`), optional
`scenario` and `settings`, a `summary` (resources, calls, failed, retries, makespan, concurrency, resources per kind),
`eventCount` and `events` (event format version 2). Exported as `{ format: "resourcegraph.run", version: 1, run }`
(`RUN_FORMAT_VERSION`); a change to that wrapper bumps it, and `parseRunFile` keeps reading the old one. Import also
takes plain NDJSON (a recorder's file). Summaries are always recomputed from the events, never trusted.

`main.ts` keeps a session per run and saves it through `RunStore` when it ends: a simulation finishes or is replaced,
a log is loaded, a stream closes, the graph is cleared. Opening a saved run does not save it again.

Today the only store is `IndexedDbRunStore` (database `resourcegraph`, object stores `runs` for the meta and `events`
for the event lists, so the list never loads events). **Moving to PostgreSQL** (not built; the site stays static
until then):

- A small backend owns the database; the browser never holds database credentials. It serves
  `GET /api/runs` (meta, newest first), `GET /api/runs/:id` (meta and events), `PUT /api/runs/:id`,
  `PATCH /api/runs/:id` (`{ name }`) and `DELETE /api/runs/:id`, behind the central sign-in.
- `HttpRunStore implements RunStore` calls those five routes; `main.ts` picks it instead of IndexedDB when the API is
  configured. Nothing else changes. A one-off "upload my browser runs" copies `IndexedDbRunStore.list()/get()` to it.
- Tables:

  ```sql
  create table runs (
    id uuid primary key,
    name text not null check (length(name) between 1 and 120),
    created_at timestamptz not null,
    source text not null check (source in ('simulated', 'replayed', 'live', 'recorded')),
    scenario text,
    settings jsonb,
    summary jsonb not null,           -- recomputed by the server from the events on write
    event_count integer not null,
    run_format integer not null default 1,
    owner text not null               -- the signed-in person
  );
  create table run_events (
    run_id uuid not null references runs (id) on delete cascade,
    seq integer not null,             -- order within the run
    ts double precision not null,
    event text not null,              -- call.started, resource.ready, ...
    body jsonb not null,              -- the whole event, event format version 2
    primary key (run_id, seq)
  );
  create index run_events_by_event on run_events (run_id, event);
  ```

- Which events are stored: all of them, as the run produced them (including `run.info`, `resource.ready` and
  retries), so a run can be replayed and re-analysed with a later version of `src/core/timing.ts`. Derived numbers
  (the timeline, the critical path, the impact ranking) are not stored; the summary is a cache for the list.
- Comparing runs across people or machines then becomes a query over `runs.summary` plus `compareRuns` on two
  fetched runs. A per-call table (kind, queued, ready, start, end) can be added later as a materialised view if
  cross-run statistics need SQL.

## Later: running as a service

Partly built: the C# worker (`dotnet/`) has the API below for contract version 3, locally or for callers with a key, with
its runs in PostgreSQL. The site itself stays a static page and keeps its own runs in the browser. Not built: shared resources between runs, and the same API for blueprints (version 2). Choices that changed the plan below:

- The workers are C#, because the code that makes things shares the caller's classes. JobKit and AppKeys are TypeScript
  kits and cannot run inside it. A run stays with the worker that started it (a lease), and interrupted runs are ended
  instead of resumed. For callers on other
  computers it checks keys in the AppKeys format itself (`arrange.app_keys`).
- Its tables are `arrange.runs`, `arrange.run_resources` and `arrange.run_events` (`PostgresRunStore.cs`), not the ones
  below. Secrets in a result go through the one-time claim and are never stored: a restart before the claim loses the
  passwords, and the run should then be destroyed and made again.

The plan as first written:

- **The contract** is `src/core/arrange/contract.ts` (README, "Arrange request and result"): an `ArrangeRequest`
  comes in, an `ArrangeResult` goes back with the final names and external ids. Both are versioned and have JSON
  Schemas in `public/schemas/`. The site already opens both as files: a request shows its plan with the final names
  before anything runs; a result (with its events) shows the run and what was handed over.
- **API**, on the same domain:
  - `POST /api/arrange` takes an ArrangeRequest, checks it with `parseArrangeRequest`, stores it, queues a job and
    answers `202 Accepted` with `{ runId, status: "queued" }` and a `Location` header. The same `requestId` again returns
    the same run (idempotent).
  - `GET /api/arrange/:id` returns the ArrangeResult so far (`queued`, `running`, `ready`, `failed`, `cleaned-up`).
  - `GET /api/arrange/:id/events` streams the run's events as server-sent events. It is the same event format the
    site's Live tab already reads, so the site shows a background run live without changes.
  - `DELETE /api/arrange/:id` tears down what the run made with cleanup `delete` (or everything, with `?all=1`) and
    sets the status to `cleaned-up`.
  - When the request has a `callback`, the result is also posted there when it is ready or failed.
- **Queue and workers.** A jobs table with leases, using [JobKit](https://github.com/sjoerdvanloon/ArchitectureV1/blob/main/docs/JobKit.md).
  The owner's job library has guarded status writes, lease tokens and resume, so a crashed worker's run is picked up
  again. A worker runs the headless runner (`runArrangement`, see the recorder) unchanged: it has no DOM and no
  browser APIs. It writes each event to `run_events` as it goes; the SSE route tails that table.
- **PostgreSQL**, building on the runs plan above (`runs`, `run_events`):
  ```sql
  create table arrange_requests (
    id uuid primary key, request_id text not null, caller text not null,   -- the calling system (its AppKeys key)
    body jsonb not null, received_at timestamptz not null default now(), unique (caller, request_id));
  -- runs gets: request uuid references arrange_requests, status text, environment text, started_at, ended_at
  create table arrange_resources (
    run_id uuid not null references runs (id) on delete cascade, key text not null, node text not null,
    kind text not null, name text not null, external_id text, action text not null, scope_key text not null,
    cleanup text not null, deleted_at timestamptz, primary key (run_id, key));
  create index arrange_resources_by_scope on arrange_resources (scope_key, kind, name);  -- "already there" lookups
  create table arrangements (id text primary key, body jsonb not null, revision integer not null, updated_at timestamptz);
  create table blocks (id text primary key, body jsonb not null, updated_at timestamptz);
  ```
  `ArrangeStore` and `RunStore` get PostgreSQL implementations next to the IndexedDB ones.
- **Adapters per environment.** For each test environment there is a configuration naming the adapter set (the
  `create` / `findByName` / `delete` calls per kind) and its base URL. Its secrets (the test API's client id and secret)
  live in Infisical, are read from the environment as `ARRANGE_ENV_<NAME>_…` and are checked at start. They never come
  in a request (`parseArrangeRequest` refuses fields that look like secrets) and never go in a result or an event.
- **Service-to-service auth: AppKeys.** ArchitectureV1's [AppReg](https://github.com/sjoerdvanloon/ArchitectureV1/blob/main/docs/AppReg.md)
  is an embedded OAuth engine for access *a person delegates* (PKCE, device code, refresh tokens tied to an account),
  and its spec keeps machine-to-machine grants out of scope. [AppKeys](https://github.com/sjoerdvanloon/ArchitectureV1/blob/main/docs/AppKeys.md)
  is the owner's kit for server-to-server credentials: `Bearer` keys with a prefix, stored as a SHA-256 hash and
  compared in constant time, with scopes, expiry, rotation and revocation, and an admin section. So a calling pipeline
  gets an AppKeys key (prefix `rgk_`, scopes `arrange:run`, `arrange:read`, `arrange:teardown`), kept in its own
  secrets store. A developer's local script that acts for a person can use AppReg's device code later, if that is ever
  needed.
- **The owner's default modules** are in place (see "The server part"): SignInKit with its developer mode, ErrorLog,
  FeedbackKit, HealthKit and BlueprintKit on AdminKit. When one is added or dropped, its page and the integration matrix
  in ArchitectureV1 change in the same piece of work.

## Rules for changes

- Logic goes in `src/core/` with a test in `tests/`; `src/core/` must not touch the DOM or import sigma.
- A change to the event format updates `src/core/events.ts`, the README's table and `public/console-examples.html`
  together. A breaking change is a new version: `parseEvent` keeps reading versions 1 and 2.
- Text from logs and streams is untrusted: only `textContent`, never `innerHTML`.
- Controls are SjoerdUi elements (`@sjoerdvanloon/ui` 0.27.0, vendored in `vendor/` with its receipt and the
  distribution test `tests/vendor.test.ts`); plain buttons and fields use SjoerdUi's `--sj-*` tokens. To upgrade, copy
  the canonical archive another app pins for a tagged version, never an untagged one.
- Settings: `settings.json` says what each is for; `hosted: required` ones must be on Vercel (production), or its build stops. A new one goes into `settings.json` and `.env.example` in the same change; online values live in
  Infisical (project `resourcegraph`, `prod`). `docs/DEPLOYMENT.md` says who writes which.
- `npm run sample` after changing the simulator, then commit the new sample; `npm run recorder` after changing the
  recorder, the runner, `contract.ts` or `blueprint.ts`, then commit the built `public/*.mjs`; `npm run schemas` after
  changing the contract's schemas.

## Deploy

The worker's side (Render, Neon, its settings and first set-up) is in [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md). Raising
`SchemaVersion` needs `npm run online:setup -- --tables` before the merge to `main`. A setting the worker starts needing
goes into `render.yaml` too.

The site and its function on Vercel (`vercel.json`, `.vercel/output`), project `resourcegraphv1`, address
`resourcegraph.sjoerdvanloon.nl`. Connected to this GitHub repo: **a push to `main` deploys production**, another branch
gets a preview; no hand deploy. `/version.json` is written at the end of the build (`scripts/version-file.mjs`,
HealthKit 0.3 schema, commit from `VERCEL_GIT_COMMIT_SHA`, `Cache-Control: no-store`). After a push, check that the live
`/version.json` names the pushed commit.

Of the shared modules it uses SjoerdUi, SignInKit, AppKeys, AdminKit, ErrorLog, FeedbackKit, HealthKit and BlueprintKit.
Not PerfDash: the server part only has a handful of short calls.

## User requirements

- Builds on resource_state_vis: the type filter and the completed / in-progress / pending toggles stay (plus failed),
  as does a console API in the spirit of its `console-examples.html`.
- "Work with a lot of async calls which builds up a whole graph of resources": many concurrent calls, each discovering
  children and dependencies that start more calls, shown live.
- Ways in: the page API, paste or upload of an NDJSON log with replay (speed, timeline scrubber), and a live SSE or
  WebSocket stream the browser connects to directly.
- Built-in scenarios with knobs for concurrency, latency, failure rate, retries and fan-out, up to thousands of nodes.
- A layout that does not jump as nodes arrive, smooth at 5,000+ nodes; colour by state; a details panel with call
  timings and retries; live counters, throughput and the critical chain.
