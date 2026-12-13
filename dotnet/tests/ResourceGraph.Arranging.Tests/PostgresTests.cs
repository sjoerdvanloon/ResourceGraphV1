using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using CaseManagement.Contracts;
using CaseManagement.Worker;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Npgsql;
using ResourceGraph.Arranging.Postgres;
using ResourceGraph.Arranging.Worker;

namespace ResourceGraph.Arranging.Tests;

/// <summary>The worker with a real PostgreSQL, stopped and started again. Each test has a database of its own.</summary>
public sealed class PostgresTests : IAsyncLifetime
{
    /// <summary>The system under test stays when the worker restarts, so it is shared by the workers of one test.</summary>
    private readonly FakeCaseApi _system = new(new() { MaxLatencyMs = 0, BusyRate = 0 });
    private readonly string _name = $"arrange_test_{Guid.NewGuid():N}";
    private NpgsqlConnectionStringBuilder _server = null!;
    private string _database = "";

    public async Task InitializeAsync()
    {
        var address = Environment.GetEnvironmentVariable("ARRANGE_DATABASE_URL");
        Assert.False(string.IsNullOrEmpty(address), "These tests need PostgreSQL: run them with \"npm run check:dotnet\".");
        _server = PostgresRunStore.Settings(address);
        Assert.True(_server.Host is "127.0.0.1" or "localhost", "These tests only run against a PostgreSQL on this computer.");
        await Sql(_server.ConnectionString, $"create database {_name}");
        _database = new NpgsqlConnectionStringBuilder(_server.ConnectionString) { Database = _name, Pooling = false }.ConnectionString;
    }

    public Task DisposeAsync() => Sql(_server.ConnectionString, $"drop database if exists {_name} with (force)");

    private static async Task<object?> Sql(string database, string sql)
    {
        await using var connection = new NpgsqlConnection(database);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return await command.ExecuteScalarAsync();
    }

    private sealed class Worker : IAsyncDisposable
    {
        private readonly WebApplicationFactory<Program> _factory;
        public HttpClient Http { get; }
        public ArrangeClient Client { get; }
        public List<WireAccepted> Started { get; } = [];

        public Worker(string database, ICaseApi api, double leaseSeconds = 30, bool requireKeys = false)
        {
            _factory = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.UseSetting("ARRANGE_DATABASE_URL", database).ConfigureTestServices(s =>
            {
                s.AddSingleton(api);
                s.AddSingleton(new ArrangingOptions { RetryDelay = TimeSpan.FromMilliseconds(1), Lease = TimeSpan.FromSeconds(leaseSeconds), RequireKeys = requireKeys });
            }));
            Http = _factory.CreateClient();
            Client = new(Http, new("test-03", new("482")) { Started = Started.Add });
        }

        public ValueTask DisposeAsync() => _factory.DisposeAsync();
    }

    /// <summary>Does something in the middle of making a user.</summary>
    private sealed class OnUser(FakeCaseApi inner, Func<Task> before) : ICaseApi
    {
        public Task<Guid> CreateGroup(string name) => inner.CreateGroup(name);
        public async Task<Guid> CreateUser(string name, string password, bool active, IReadOnlyCollection<Guid> groups)
        {
            await before();
            return await inner.CreateUser(name, password, active, groups);
        }
        public Task<Guid> CreateCaseType(string name, IReadOnlyCollection<Guid> handledBy) => inner.CreateCaseType(name, handledBy);
        public Task<string> CreateCase(string subject, Guid caseType, Guid reporter, Guid? handler) => inner.CreateCase(subject, caseType, reporter, handler);
        public Task Delete(string id) => inner.Delete(id);
    }

    private static (ArrangeGraph Graph, Ref<FinalUser> Anna) Graph()
    {
        var graph = new ArrangeGraph();
        var support = graph.Add("support", new UserGroupSpec { Name = "Support" });
        var anna = graph.Add("anna", new UserSpec { UserGroups = { support }, OutOfOffice = new(new(2026, 12, 24), new(2027, 1, 2), "Away") });
        var type = graph.Add("leave", new CaseTypeSpec { Name = "Leave request", HandledBy = { support } });
        graph.Add("case", new CaseSpec { Subject = "Two days off", CaseType = type, Reporter = anna });
        return (graph, anna);
    }

    private static async Task<WireResult> Wait(Worker worker, string id) => (await worker.Http.GetFromJsonAsync<WireResult>($"api/arrange/{id}?wait=20", ArrangeJson.Options))!;

    private static async Task<WireResult> Destroy(Worker worker, string id)
    {
        var answer = await worker.Http.DeleteAsync($"api/arrange/{id}");
        Assert.Equal(HttpStatusCode.Accepted, answer.StatusCode);
        return await Wait(worker, (await answer.Content.ReadFromJsonAsync<WireAccepted>(ArrangeJson.Options))!.RunId);
    }

    [Fact]
    public async Task A_run_is_the_same_after_a_restart_and_can_still_be_destroyed()
    {
        string id, result, events, password;
        await using (var first = new Worker(_database, _system))
        {
            var (graph, anna) = Graph();
            password = (await first.Client.ArrangeAsync(graph, "Leave")).EnsureReady().Get(anna).Password;
            id = first.Started[0].RunId;
            result = await first.Http.GetStringAsync($"api/arrange/{id}");
            events = await first.Http.GetStringAsync($"api/arrange/{id}/events");
        }

        await using var second = new Worker(_database, _system);
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(result), JsonNode.Parse(await second.Http.GetStringAsync($"api/arrange/{id}"))));
        var again = await second.Http.GetStringAsync($"api/arrange/{id}/events");
        Assert.Equal(Events(events), Events(again), JsonNode.DeepEquals);
        Assert.Contains("arrange.item", events);

        var run = Assert.Single((await second.Http.GetFromJsonAsync<JsonObject>("api/arrange"))!["runs"]!.AsArray())!;
        Assert.Equal(["Leave", "ready", "arrange", "4", "0"], new[] { "name", "status", "action", "resources", "failed" }.Select(p => run[p]!.ToString()));

        // The password was collected once and is nowhere in the database.
        Assert.Equal(0L, await Sql(_database, $"select (select count(*) from arrange.runs r where r::text like '%{password}%') + (select count(*) from arrange.run_resources r where r::text like '%{password}%') + (select count(*) from arrange.run_events e where e::text like '%{password}%')"));
        using var claim = new HttpRequestMessage(HttpMethod.Post, $"api/arrange/{id}/claim") { Headers = { { Wire.ClaimHeader, "x" } } };
        var refused = await second.Http.SendAsync(claim);
        Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
        Assert.Contains("no longer has the passwords", await refused.Content.ReadAsStringAsync());

        Assert.Equal(RunStatus.Destroyed, (await Destroy(second, id)).Status);
        Assert.Empty(_system.Ids);
    }

    private static List<JsonNode> Events(string stream) =>
        [.. stream.Split('\n').Where(l => l.StartsWith("data: [", StringComparison.Ordinal)).SelectMany(l => JsonNode.Parse(l[6..])!.AsArray()).Select(e => e!)];

    private static async Task<string[]> Listed(Worker worker) => [.. (await worker.Http.GetFromJsonAsync<JsonObject>("api/arrange"))!["runs"]!.AsArray().Select(r => $"{r!["action"]} {r["status"]} {r["stillThere"]} {r["destroyedBy"]}".TrimEnd())];

    [Fact]
    public async Task The_list_says_what_was_destroyed_also_for_runs_from_before_it_did()
    {
        string[] listed;
        await using (var first = new Worker(_database, _system))
        {
            await first.Client.ArrangeAsync(Graph().Graph, "By id");
            var arranged = await first.Client.ArrangeAsync(Graph().Graph, "By its resources");
            Assert.Equal(["arrange ready 4", "arrange ready 4"], await Listed(first));
            await Destroy(first, first.Started[0].RunId);
            await using (var other = new PostgresRunStore(_database))
            {
                // What a worker asks that no longer has the run in memory.
                var made = arranged.Result.Resources.Select(r => new SavedResource(r.Key, r.Kind, [], r.Name, r.ExternalId, null, false, null, null)).ToList();
                Assert.Equal(arranged.RunId, await other.MadeByAsync("test-03", made, default));
                Assert.Equal(arranged.RunId, await other.MadeByAsync("test-03", made[..2], default));
                Assert.Null(await other.MadeByAsync("test-04", made, default));
                Assert.Null(await other.MadeByAsync("test-03", [.. made[..3], made[3] with { ExternalId = "another" }], default));
            }
            await first.Client.DestroyAsync(arranged);
            listed = await Listed(first);
            var byId = (string)(await first.Http.GetFromJsonAsync<JsonObject>("api/arrange"))!["runs"]![1]!["runId"]!;
            Assert.Equal(["destroy destroyed", "destroy destroyed", $"arrange ready 0 {first.Started[2].RunId}", $"arrange ready 0 {byId}"], listed);
        }

        // A database from before the column: the destroy by id names its run in its request, the other one does not.
        await Sql(_database, "drop table arrange.schema_version; alter table arrange.runs drop column destroys; drop index arrange.run_resources_external");
        await using var second = new Worker(_database, _system);
        Assert.Equal([listed[0], listed[1], "arrange ready 4", listed[3]], await Listed(second));
        // Cleaning up may take the arrange run away before the run that destroyed it.
        await Sql(_database, "delete from arrange.runs where action = 'arrange'");
        Assert.Equal(listed[..2], await Listed(second));
    }

    [Fact]
    public async Task After_a_crash_it_says_what_is_there_and_what_may_be()
    {
        string id;
        await using (var first = new Worker(_database, _system))
        {
            await first.Client.ArrangeAsync(Graph().Graph, "Leave");
            id = first.Started[0].RunId;
        }
        // As the database looks when the worker dies while it makes "leave": "case" was not begun.
        await Sql(_database, "update arrange.runs set status = 'running', ended_at = null, held_until = now(); update arrange.run_resources set status = null, external_id = null, set_values = null where key in ('leave', 'case'); update arrange.run_resources set started = false where key = 'case'");

        await using var second = new Worker(_database, _system);
        var result = await Wait(second, id);
        Assert.Equal(RunStatus.Failed, result.Status);
        Assert.Equal([ResourceStatus.Created, ResourceStatus.Created, ResourceStatus.Failed, ResourceStatus.Skipped], result.Resources.Select(r => r.Status));
        Assert.Contains("may or may not", result.Resources[2].Error);
        Assert.Equal("the worker stopped", result.Resources[3].Error);
        Assert.EndsWith("event: end\ndata: {}\n\n", await second.Http.GetStringAsync($"api/arrange/{id}/events"));
        // Only what is certainly there is destroyed; "leave" still uses the group in the strict API.
        Assert.Equal(2, (await Destroy(second, id)).Resources.Count);
    }

    [Fact]
    public async Task Stopping_the_worker_ends_its_run_properly()
    {
        var reached = new TaskCompletionSource();
        string id;
        await using (var first = new Worker(_database, new OnUser(_system, async () => { reached.TrySetResult(); await Task.Delay(300); })))
        {
            var answer = await first.Http.PostAsJsonAsync("api/arrange", new WireRequest { Action = ArrangeAction.Arrange, RequestId = "stopped", Scope = new("482"), Environment = "test-03", Graph = Graph().Graph.ToWire() }, ArrangeJson.Options);
            id = (await answer.Content.ReadFromJsonAsync<WireAccepted>(ArrangeJson.Options))!.RunId;
            await reached.Task;
        }
        await using var second = new Worker(_database, _system);
        var result = await Wait(second, id);
        // The user that was being made was finished and is on record; the case that waited for it was never begun.
        Assert.Equal(ResourceStatus.Created, result.Resources.Single(r => r.Key == "anna").Status);
        Assert.Equal(ResourceStatus.Skipped, result.Resources.Single(r => r.Key == "case").Status);
        Assert.Equal(RunStatus.Destroyed, (await Destroy(second, id)).Status);
        Assert.Empty(_system.Ids);
    }

    [Fact]
    public async Task Without_its_database_the_worker_makes_nothing_new()
    {
        // The tables go away while "anna" is being made.
        var away = false;
        await using var worker = new Worker(_database, new OnUser(_system, async () =>
        {
            if (away) return;
            away = true;
            await Sql(_database, "alter schema arrange rename to away");
        }));
        var graph = new ArrangeGraph();
        var anna = graph.Add("anna", new UserSpec());
        graph.Add("leave", new CaseSpec { Subject = "x", CaseType = graph.Add("type", new CaseTypeSpec { Name = "Leave" }), Reporter = anna });
        var arranged = await worker.Client.ArrangeAsync(graph);
        Assert.NotEqual(Guid.Empty, arranged.Get(anna).UserId); // Made, so it is still handed over.
        Assert.Contains("could not be saved, so this was not made", arranged.Errors.Single(e => e.Contains("leave", StringComparison.Ordinal)));
        Assert.Contains("did not start this run", (await Assert.ThrowsAsync<ArrangeException>(() => worker.Client.ArrangeAsync(Graph().Graph))).Message);

        await Sql(_database, "alter schema away rename to arrange");
        Assert.Equal(RunStatus.Destroyed, (await worker.Client.DestroyAsync(arranged)).Status);
    }

    /// <summary>While "anna" is being made, "support" is there and "leave" comes next to it.</summary>
    private static async Task BothOthersMade(Worker worker)
    {
        for (var attempt = 0; attempt < 100 && (await Listed(worker))[0] != "arrange running 2"; attempt++) await Task.Delay(50);
        Assert.Equal(["arrange running 2"], await Listed(worker));
    }

    [Fact]
    public async Task A_new_version_starts_next_to_the_old_one_and_leaves_its_run_alone()
    {
        TaskCompletionSource reached = new(), go = new();
        await using var old = new Worker(_database, new OnUser(_system, async () => { reached.TrySetResult(); await go.Task; }), leaseSeconds: 0.6);
        var sent = await old.Http.PostAsJsonAsync("api/arrange", new WireRequest { Action = ArrangeAction.Arrange, RequestId = "long", Scope = new("482"), Environment = "test-03", Graph = Graph().Graph.ToWire() }, ArrangeJson.Options);
        var run = (await sent.Content.ReadFromJsonAsync<WireAccepted>(ArrangeJson.Options))!;
        await reached.Task;

        await using var next = new Worker(_database, _system, leaseSeconds: 0.6);
        await BothOthersMade(next);
        await Task.Delay(1_500); // Longer than the lease: the old worker keeps saying that the run is its own.
        Assert.Equal(["arrange running 2"], await Listed(next));
        var early = await next.Http.GetStringAsync($"api/arrange/{run.RunId}/events");
        Assert.Contains("call.started", early);
        Assert.DoesNotContain("event: end", early); // So the browser comes back for the rest.
        Assert.Equal(HttpStatusCode.Conflict, (await next.Http.DeleteAsync($"api/arrange/{run.RunId}")).StatusCode);

        var waiting = Wait(next, run.RunId);
        go.SetResult();
        Assert.Equal(RunStatus.Ready, (await waiting).Status);
        Assert.Contains("event: end", await next.Http.GetStringAsync($"api/arrange/{run.RunId}/events"));
    }

    [Fact]
    public async Task A_database_that_is_up_to_date_is_not_locked_at_start()
    {
        await using (var first = new PostgresRunStore(_database)) await first.OpenAsync(TimeSpan.FromSeconds(30), default);
        // As a save of the old worker that is halfway.
        await using var connection = new NpgsqlConnection(_database);
        await connection.OpenAsync();
        await using var transaction = await connection.BeginTransactionAsync();
        await using (var save = new NpgsqlCommand("select * from arrange.runs for update", connection, transaction)) await save.ExecuteNonQueryAsync();
        await using var second = new PostgresRunStore(_database);
        await second.OpenAsync(TimeSpan.FromSeconds(30), default).WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task A_worker_that_was_away_too_long_makes_nothing_more()
    {
        TaskCompletionSource reached = new(), go = new();
        await using var slow = new Worker(_database, new OnUser(_system, async () => { reached.TrySetResult(); await go.Task; }));
        var sent = await slow.Http.PostAsJsonAsync("api/arrange", new WireRequest { Action = ArrangeAction.Arrange, RequestId = "away", Scope = new("482"), Environment = "test-03", Graph = Graph().Graph.ToWire() }, ArrangeJson.Options);
        var run = (await sent.Content.ReadFromJsonAsync<WireAccepted>(ArrangeJson.Options))!;
        await reached.Task;

        // It comes into view as abandoned only after the other worker started.
        await using var other = new Worker(_database, _system, leaseSeconds: 0.6);
        await BothOthersMade(other);
        await Sql(_database, "update arrange.runs set held_until = now() - interval '1 second'");
        Assert.Equal(RunStatus.Failed, (await Wait(other, run.RunId)).Status);

        go.SetResult();
        Assert.Equal(RunStatus.Failed, (await Wait(slow, run.RunId)).Status);
        // The user it was making is there after all, and on record; the case was refused before its call.
        Assert.Equal("anna created, case failed, leave created, support created", await Sql(_database, "select string_agg(key || ' ' || status, ', ' order by key) from arrange.run_resources"));
        Assert.Equal("failed", await Sql(_database, "select status from arrange.runs"));
        Assert.Equal(RunStatus.Destroyed, (await Destroy(other, run.RunId)).Status);
        Assert.Empty(_system.Ids);
    }

    [Fact]
    public async Task Old_runs_are_deleted_unless_something_is_still_there()
    {
        await using (var first = new Worker(_database, _system))
        {
            await first.Client.ArrangeAsync(Graph().Graph, "gone");
            await Destroy(first, first.Started[0].RunId);
            await first.Client.ArrangeAsync(Graph().Graph, "partly gone");
            await Destroy(first, first.Started[1].RunId);
            await first.Client.ArrangeAsync(Graph().Graph, "there");
            await first.Client.ArrangeAsync(Graph().Graph, "new and gone");
            await Destroy(first, first.Started[3].RunId);
        }
        await Sql(_database, "update arrange.runs set created_at = now() - interval '91 days' where name not like '%new and gone'; delete from arrange.run_resources where key = 'support' and run_id = (select id from arrange.runs where name = 'Destroy partly gone')");
        await using var store = new PostgresRunStore(_database);
        Assert.Equal(2, await store.CleanAsync(default));
        Assert.Equal("Destroy new and gone, Destroy partly gone, new and gone, partly gone, there", await Sql(_database, "select string_agg(name, ', ' order by name collate \"C\") from arrange.runs"));
        Assert.Equal(0, await store.CleanAsync(default));
    }

    [Fact]
    public async Task Health_says_only_whether_the_database_answers()
    {
        await using (var well = new Worker(_database, _system))
        {
            // Anyone may ask, also through another host name than this computer's.
            using var ask = new HttpRequestMessage(HttpMethod.Get, "api/health") { Headers = { Host = "arrange.example" } };
            var answer = await well.Http.SendAsync(ask);
            Assert.Equal("""{"service":"resourcegraph-worker","ready":true,"status":"ready"}""", await answer.Content.ReadAsStringAsync());
            Assert.Equal(HttpStatusCode.OK, answer.StatusCode);
        }
        await using var ill = new Worker(_database, _system);
        _ = ill.Http;
        await Sql(_database, "alter schema arrange rename to away");
        var unwell = await ill.Http.GetAsync("api/health");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, unwell.StatusCode);
        Assert.Equal("""{"service":"resourcegraph-worker","ready":false,"status":"unavailable"}""", await unwell.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task With_keys_a_caller_can_do_what_its_key_may()
    {
        await using var worker = new Worker(_database, _system, requireKeys: true);
        // From another computer: the key is what counts.
        worker.Http.DefaultRequestHeaders.Host = "arrange.example";
        await using var store = new PostgresRunStore(_database);
        async Task Use(params string[] rights) => worker.Http.DefaultRequestHeaders.Authorization = new("Bearer", await ArrangeKey.CreateAsync(store, "test", rights, DateTimeOffset.UtcNow.AddDays(1), "tests"));

        var none = await worker.Http.GetAsync("api/arrange");
        Assert.Equal(HttpStatusCode.Unauthorized, none.StatusCode);
        Assert.Equal("Bearer", none.Headers.WwwAuthenticate.Single().Scheme);
        worker.Http.DefaultRequestHeaders.Authorization = new("Bearer", ArrangeKey.New());
        Assert.Contains("wrong, expired or revoked", (await Assert.ThrowsAsync<ArrangeException>(() => worker.Client.ArrangeAsync(Graph().Graph))).Message);

        await Use(ArrangeRights.Read);
        Assert.Contains("\"arrange:run\"", (await Assert.ThrowsAsync<ArrangeException>(() => worker.Client.ArrangeAsync(Graph().Graph))).Message);
        Assert.Empty(_system.Ids);

        await Use(ArrangeRights.Run);
        var (graph, anna) = Graph();
        var arranged = (await worker.Client.ArrangeAsync(graph)).EnsureReady();
        Assert.NotNull(arranged.Get(anna).Password);
        Assert.Contains("\"arrange:destroy\"", (await Assert.ThrowsAsync<ArrangeException>(() => worker.Client.DestroyAsync(arranged))).Message);
        Assert.Equal(HttpStatusCode.Forbidden, (await worker.Http.DeleteAsync($"api/arrange/{arranged.RunId}")).StatusCode);

        await Use(ArrangeRights.Read);
        Assert.Contains("event: end", await worker.Http.GetStringAsync($"api/arrange/{arranged.RunId}/events"));
        await Use(ArrangeRights.Destroy);
        Assert.Equal(RunStatus.Destroyed, (await worker.Client.DestroyAsync(arranged)).Status);

        Assert.True((long)(await Sql(_database, "select min(usage_count) from arrange.app_keys"))! > 0);
        await Sql(_database, "update arrange.app_keys set revoked_at = now()");
        Assert.Equal(HttpStatusCode.Unauthorized, (await worker.Http.GetAsync("api/arrange")).StatusCode);
        await Sql(_database, "update arrange.app_keys set revoked_at = null, expires_at = now()");
        Assert.Equal(HttpStatusCode.Unauthorized, (await worker.Http.GetAsync("api/arrange")).StatusCode);
        await Sql(_database, "alter table arrange.app_keys rename to away");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await worker.Http.GetAsync("api/arrange")).StatusCode);
    }

    [Fact]
    public async Task With_keys_the_site_may_ask_and_hears_why_not()
    {
        await using var worker = new Worker(_database, _system, requireKeys: true);
        foreach (var path in new[] { "api/arrange", "api/arrange/x/events" })
            foreach (var (origin, open) in new[] { ("https://resourcegraph.sjoerdvanloon.nl", true), ("https://evil.example", false) })
            {
                using var ask = new HttpRequestMessage(HttpMethod.Options, path) { Headers = { { "Origin", origin }, { "Access-Control-Request-Headers", "authorization" } } };
                var asked = await worker.Http.SendAsync(ask);
                Assert.Equal((HttpStatusCode.NoContent, open), (asked.StatusCode, asked.Headers.TryGetValues("Access-Control-Allow-Headers", out var allowed) && allowed.Single().Contains("Authorization", StringComparison.Ordinal)));
                using var get = new HttpRequestMessage(HttpMethod.Get, path) { Headers = { { "Origin", origin } } };
                var refused = await worker.Http.SendAsync(get);
                Assert.Equal((HttpStatusCode.Unauthorized, open), (refused.StatusCode, refused.Headers.Contains("Access-Control-Allow-Origin")));
            }
    }

    [Fact]
    public async Task A_key_has_the_format_of_AppKeys()
    {
        Assert.Matches("^rgk_[A-Za-z0-9_-]{43}$", ArrangeKey.New());
        Assert.NotEqual(ArrangeKey.New(), ArrangeKey.New());
        // From AppKeys 0.5.0: await hashKey("rgk_" + "a".repeat(43)).
        Assert.Equal("945f5aedc50f052fdc414a7af6b78d5b8acffa86f7f3128b3705e516ef01e7b2", ArrangeKey.Hash("rgk_" + new string('a', 43)));
        await using var store = new PostgresRunStore(_database);
        await Assert.ThrowsAsync<ArgumentException>(() => ArrangeKey.CreateAsync(store, "x", ["arrange:everything"], DateTimeOffset.UtcNow.AddDays(1), "tests"));
        await Assert.ThrowsAsync<ArgumentException>(() => ArrangeKey.CreateAsync(store, "x", [], DateTimeOffset.UtcNow.AddDays(1), "tests"));
        await Assert.ThrowsAsync<ArgumentException>(() => ArrangeKey.CreateAsync(store, "x", [ArrangeRights.Read], DateTimeOffset.UtcNow, "tests"));
    }

    [Fact]
    public async Task The_online_role_can_do_the_work_but_not_change_the_tables_or_make_keys()
    {
        var role = $"arrange_test_{string.Concat(Guid.NewGuid().ToString("N").Select(c => (char)('a' + c % 26)))}";
        try
        {
            await using var owner = new PostgresRunStore(_database);
            await owner.OpenAsync(TimeSpan.FromSeconds(30), default);
            await owner.MakeRoleAsync(role, "the-first-password-of-the-role");
            await owner.MakeRoleAsync(role, "another-password-of-the-role");
            var online = new NpgsqlConnectionStringBuilder(_database) { Username = role, Password = "another-password-of-the-role" }.ConnectionString;
            await using (var worker = new Worker(online, _system, requireKeys: true))
            {
                worker.Http.DefaultRequestHeaders.Authorization = new("Bearer", await ArrangeKey.CreateAsync(owner, "test", ArrangeRights.All, DateTimeOffset.UtcNow.AddDays(1), "tests"));
                var arranged = (await worker.Client.ArrangeAsync(Graph().Graph)).EnsureReady();
                Assert.Equal(RunStatus.Destroyed, (await worker.Client.DestroyAsync(arranged)).Status);
                Assert.Equal(["destroy destroyed", $"arrange ready 0 {worker.Started[1].RunId}"], await Listed(worker));
            }
            await Sql(_database, "update arrange.runs set created_at = now() - interval '91 days'");
            await using (var store = new PostgresRunStore(online))
            {
                Assert.Equal(2, await store.CleanAsync(default));
                await Assert.ThrowsAsync<PostgresException>(() => ArrangeKey.CreateAsync(store, "x", ArrangeRights.All, DateTimeOffset.UtcNow.AddDays(1), "tests"));
                await Sql(_database, "update arrange.schema_version set version = 0");
                Assert.Contains("newer tables", (await Assert.ThrowsAsync<InvalidOperationException>(() => store.OpenAsync(TimeSpan.FromSeconds(30), default))).Message);
            }
            await Assert.ThrowsAsync<PostgresException>(() => Sql(online, "update arrange.app_keys set scopes = '{}'"));
            await Assert.ThrowsAsync<ArgumentException>(() => owner.MakeRoleAsync(role, "it's-not-a-password-for-sql"));
        }
        finally
        {
            await Sql(_database, $"drop owned by {role}; drop role {role}");
        }
    }

    [Fact]
    public async Task A_request_id_stays_used()
    {
        await using (var first = new Worker(_database, _system)) await first.Client.ArrangeAsync(Graph().Graph, requestId: "same");
        await using var second = new Worker(_database, _system);
        Assert.Contains("already received", (await Assert.ThrowsAsync<ArrangeException>(() => second.Client.ArrangeAsync(Graph().Graph, requestId: "same"))).Message);
    }

    [Fact]
    public void An_address_is_read_and_a_bad_one_never_shows_its_password()
    {
        var read = PostgresRunStore.Settings("postgresql://me:p%40ss@db.example:6543/runs?sslmode=verify-full&channel_binding=require");
        Assert.Equal(("db.example", 6543, "runs", "me", "p@ss", SslMode.VerifyFull), (read.Host, read.Port, read.Database, read.Username, read.Password, read.SslMode));
        foreach (var bad in new[] { "postgres://me:hunter22@db/runs?sslmode=maybe", "Host=db;Nonsense=hunter22", "postgres://me:hunter22@db" })
            Assert.DoesNotContain("hunter22", Assert.ThrowsAny<ArgumentException>(() => PostgresRunStore.Settings(bad)).ToString());
    }
}
