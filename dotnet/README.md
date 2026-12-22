# Arranging with typed C# classes

A test project describes what it needs as typed specs, a worker makes it, and the test project gets complete final
objects back, links included. While it runs, [Resource Graph](https://resourcegraph.sjoerdvanloon.nl) shows it live.

| Project | What | Who uses it |
| --- | --- | --- |
| `src/ResourceGraph.Arranging` | The attributes, the graph, the client and the JSON contract (version 3). No dependencies, net8.0 and net10.0 | Both sides |
| `src/ResourceGraph.Arranging.Worker` | Runs arrangers in the background behind `/api/arrange`, net10.0 | The worker |
| `src/ResourceGraph.Arranging.Postgres` | Saves the worker's runs in PostgreSQL, net10.0 with Npgsql | The worker |
| `samples/CaseManagement.Contracts` | Specs and final classes for groups, users, case types and cases | Both sides |
| `samples/CaseManagement.Worker` | A worker with four arrangers on a strict API in memory | |
| `samples/CaseManagement.Demo` | What a test project does | |
| `tests/ResourceGraph.Arranging.Tests` | The client and the worker together, over HTTP | |

Try it, from the repository's main folder, in two terminals. The first also starts a local PostgreSQL, so Docker Desktop
must be running:

```
npm run worker
dotnet run --project dotnet/samples/CaseManagement.Demo -- --cases 200 --wait
```

Open the link the demo prints and press **Connect**. The browser may ask whether the site may reach this computer. Later,
**Runs → Saved by a worker → Show runs** on the site lists every run the worker kept.

## 1. The classes both sides share

```csharp
[ArrangeKind("user")]
public sealed class UserSpec : ISpecResource<FinalUser>, IUser
{
    public string? Name { get; init; }                 // left out: the arranger picks one
    public bool Active { get; init; } = true;
    public OutOfOffice? OutOfOffice { get; init; }     // a plain value, sent inside the user
    public List<Ref<FinalUserGroup>> UserGroups { get; init; } = [];   // links to other resources
}

public sealed class FinalUser : IFinalResource, IUser
{
    [ArrangeSets(Id = true)] public Guid UserId { get; set; }          // filled by the arranger
    [ArrangeSets] public string Name { get; set; } = "";
    [ArrangeSets(Secret = true)] public string Password { get; set; } = "";

    public bool Active { get; set; }                   // copied from the spec
    public OutOfOffice? OutOfOffice { get; set; }
    public FinalUserGroup[] UserGroups { get; set; } = [];             // the real final groups
}
```

Every property of a final class is filled in exactly one way:

- **`[ArrangeSets]`**: the arranger sets it and the worker sends it back. One property is the id (`Id = true`): it is how
  a destroy finds the resource again. `Secret = true` is for a password or a token (see "Secrets").
- **The same name in the spec**: copied, without going over the wire twice.
- **A `Ref` or a list of them in the spec**: linked to the final object of that resource.
- **`[ArrangeLinkedFrom(typeof(UserSpec), nameof(UserSpec.UserGroups))]`**: the other side of a link, such as
  `FinalUserGroup.Members`.

A property that fits none of these, has another type than in the spec, or is a field (only properties are read) is
reported with a sentence when the class is first used.

## 2. In the test project

```csharp
var graph = new ArrangeGraph();
var support = graph.Add("support", new UserGroupSpec { Name = "Support" });
var anna = graph.Add("anna", new UserSpec { UserGroups = { support } });

var arranger = new ArrangeClient(http, new ArrangeClientOptions("test-03", new ArrangeScope(Pipeline: "482")));
var arranged = (await arranger.ArrangeAsync(graph, "Leave request")).EnsureReady();

FinalUser user = arranged.Get(anna);     // user.UserId, user.Name, user.Password
// user.UserGroups[0] is the same object as arranged.Get(support)

await arranger.DestroyAsync(arranged);
```

Without `EnsureReady()` a run that partly failed is still usable: `arranged.Errors` says what went wrong, `Get` throws
for what was not made, and `DestroyAsync` removes what was.

## 3. In the worker

```csharp
public sealed class UserArranger(ICaseApi api) : IArranger<UserSpec, FinalUser>
{
    public async Task<FinalUser> CreateAsync(UserSpec spec, ArrangeContext context)
    {
        var name = context.UniqueName(spec.Name);      // "anna-c80c3d": unique per run
        var password = context.NewPassword();
        var groups = spec.UserGroups.Select(g => context.Get(g).GroupId).ToList();   // already made
        var id = await api.CreateUser(name, password, spec.Active, groups);
        return new() { UserId = id, Name = name, Password = password };              // only what [ArrangeSets] marks
    }

    public Task DeleteAsync(FinalUser user, ArrangeContext context) => api.Delete(user.UserId.ToString());
}
```

```csharp
builder.Services.AddArranging().Add<UserGroupArranger>().Add<UserArranger>();
app.MapArranging();
```

- A resource is made as soon as everything it links to is there, as many at once as `Concurrency` allows.
- **Only `ArrangeRetryException` is retried.** Throw it when the API certainly did nothing (a 503, a 429). After a
  timeout the user may exist already, and a retry would make a second one.
- When something fails, what needs it is skipped and the rest goes on.
- A destroy goes the other way round: first what uses a resource, then the resource. When a delete fails, what it still
  uses stays. In `DeleteAsync` the final object has only the values `[ArrangeSets]` marks, without the secrets.
- A delete should succeed when the resource is already gone, so a destroy can be sent again.
- A destroy is a run of its own. The arrange run keeps its own result (`status` is how it ended); the list says what
  is still there. `DestroyAsync` sends the resources, not the run id, so the worker looks up the newest run in that
  environment that made all of them. A request that mixes the resources of several runs is not counted for any.

## Saving the runs in PostgreSQL

```csharp
builder.Services.AddArranging().Add<UserArranger>().SaveInPostgres(address);   // postgres://… or a connection string
```

The sample worker does this when `ARRANGE_DATABASE_URL` is set; without it (plain `dotnet run`) runs stay in memory.
`npm run worker` uses the PostgreSQL in [`compose.yaml`](../compose.yaml), on `127.0.0.1:55447`. The tables are in the
schema `arrange` and are made at the first start: `runs` (with the whole request), `run_resources` and `run_events`.

- **After a restart** every run is still there: the result, the events for the live view, and `DELETE` by run id.
- **On record before it is made.** A resource is saved before the arranger is called and again right after. So when the
  worker dies, you still know what was made, and what *may* have been made (the calls in flight at that moment).
- **A run the worker stopped in is not continued.** Another worker, or the same one after a restart, marks it as
  failed once it was not heard of for 30 seconds (`ArrangingOptions.Lease`), because its caller and its
  passwords are gone. Destroy it by its id and arrange again. A call that was in flight has no id on record, so a destroy
  cannot reach it: look for the run's tag in the test environment.
- **No database, nothing new.** When a save fails, the worker makes nothing more, and refuses new runs with a 503. What
  was just made is still handed over, and saved as soon as it can be.
- **Passwords are never saved.** They are only in memory, until the caller collects them.
- **A new version can start next to the old one**, as hosts do when they deploy. A run stays with the worker that started
  it; that worker says so in the database every 10 seconds while it has runs. The new one shows such a run, but cannot
  hand over its passwords, so don't deploy while a test pipeline is arranging.
- **The database may sleep.** Without runs the worker does not touch it, and it keeps no lock or connection open.
- **Runs older than 90 days are deleted**, once a day (`SaveInPostgres(address, keepDays: 90)`). A run that still has
  resources there stays, because it is the only record of them.

## The API

| Call | What |
| --- | --- |
| `POST /api/arrange` | An arrange or destroy request. Checked completely first (400 with the reasons), then 202 with `runId`, `claim`, `events` and `watch`. A `requestId` that was already used gets 409 |
| `GET /api/arrange?limit=50` | The newest runs: name, action, status, times and counts. For an arrange run also `stillThere` (what it made and no later run deleted) and `destroyedBy` (the newest run that deleted some of it). The site reads this too |
| `GET /api/arrange/{id}?wait=20` | The result so far, without secrets; waits up to 30 seconds for the end |
| `POST /api/arrange/{id}/claim` | The result with its secrets, **once**, with the claim in the `X-Arrange-Claim` header |
| `DELETE /api/arrange/{id}` | Destroys what that run made |
| `GET /api/arrange/{id}/events` | The events as they happen (server-sent events), which the site reads |
| `GET /api/health` | With `app.MapArrangingHealth("name")`: `{service, ready, status}` for anyone, 503 when the database does not answer. It asks at most once per 15 seconds. A host that checks all the time should use another address, or the database never sleeps |

The JSON is contract version 3: [request](../public/schemas/arrange-request.v3.json),
[result](../public/schemas/arrange-result.v3.json). Both the C# tests and the site's tests read
`tests/fixtures/typed-request.v3.json`, so the two cannot drift apart.

The whole API is described in OpenAPI 3.1: [arrange-openapi.v3.json](../public/schemas/arrange-openapi.v3.json), online at
https://resourcegraph.sjoerdvanloon.nl/schemas/arrange-openapi.v3.json.

## Secrets

- The worker makes passwords; a request never has one. A spec property named like a secret is refused.
- They are returned once, only to the caller that holds the claim. They are not in the events, the live view,
  `GET /api/arrange/{id}`, the database or the worker's log; an error text that quotes one is cleaned.
- Without keys the worker answers **only this computer**.

## Keys: callers on other computers

Running it online is in [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md).

```csharp
builder.Services.AddArranging(options => options.RequireKeys = true).Add<UserArranger>().SaveInPostgres(address);
```

Then every call needs a key in the `Authorization` header, also from this computer, and any computer may call. The sample
worker does this with `ARRANGE_REQUIRE_KEYS=on`. Put https in front: a key is as good as a password.

| Right | What the key may do |
| --- | --- |
| `arrange:read` | See the runs, their results without secrets, and their events. Every key may do this |
| `arrange:run` | Arrange |
| `arrange:destroy` | Destroy, also what another caller made |

- **Make one:** `npm run --silent worker:key -- "Pipeline A" | Set-Clipboard`. It is written once; only its hash is kept.
  `--rights arrange:run,arrange:destroy` and `--days 30` change the defaults (all rights, 90 days). With
  `ARRANGE_DATABASE_URL` set it goes into that database instead of the local one.
- **Use it:** `http.DefaultRequestHeaders.Authorization = new("Bearer", key)` on the client's `HttpClient`. Keep it in the
  pipeline's own secrets store. The demo reads `ARRANGE_URL` and `ARRANGE_KEY`.
- **Stop one:** set `revoked_at` in `arrange.app_keys`. The next call with it gets 401; a live view that is open stays
  open until the run ends.
- The keys and the table are in the format of [AppKeys](https://github.com/sjoerdvanloon/AppKeysV1), which is TypeScript
  and cannot run here, so its admin page can manage them.
- With another check of your own, leave this off and use `AllowRemoteCallers` with
  `app.MapArranging().RequireAuthorization()`.

## Not there yet

- Sharing things between test runs.
- A published NuGet package: for now, reference the project.
