using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using CaseManagement.Contracts;
using CaseManagement.Worker;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using ResourceGraph.Arranging.Worker;

namespace ResourceGraph.Arranging.Tests;

/// <summary>The client and the worker together over HTTP, with the strict case API in memory.</summary>
public sealed class WorkerTests : IDisposable
{
    /// <summary>Wraps the fake API to break one call.</summary>
    private sealed class Api(FakeCaseApi inner) : ICaseApi
    {
        public Func<string, string, Exception?> OnUser { get; set; } = (_, _) => null;
        public Func<string, Exception?> OnDelete { get; set; } = _ => null;
        public int UserCalls;

        public Task<Guid> CreateGroup(string name) => inner.CreateGroup(name);
        public Task<Guid> CreateUser(string name, string password, bool active, IReadOnlyCollection<Guid> groups)
        {
            Interlocked.Increment(ref UserCalls);
            return OnUser(name, password) is { } error ? throw error : inner.CreateUser(name, password, active, groups);
        }
        public Task<Guid> CreateCaseType(string name, IReadOnlyCollection<Guid> handledBy) => inner.CreateCaseType(name, handledBy);
        public Task<string> CreateCase(string subject, Guid caseType, Guid reporter, Guid? handler) => inner.CreateCase(subject, caseType, reporter, handler);
        public Task Delete(string id) => OnDelete(id) is { } error ? throw error : inner.Delete(id);
    }

    private readonly FakeCaseApi _system = new(new() { MaxLatencyMs = 0, BusyRate = 0 });
    private readonly Api _api;
    private readonly WebApplicationFactory<Program> _factory;
    private readonly HttpClient _http;
    private readonly List<WireAccepted> _started = [];
    private readonly ArrangeClient _client;

    public WorkerTests()
    {
        _api = new(_system);
        _factory = new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.UseSetting("ARRANGE_DATABASE_URL", "").ConfigureTestServices(s =>
        {
            s.AddSingleton<ICaseApi>(_api);
            s.AddSingleton(new ArrangingOptions { RetryDelay = TimeSpan.Zero });
        }));
        _http = _factory.CreateClient();
        _client = new(_http, new("test-03", new("482")) { Started = _started.Add });
    }

    public void Dispose() => _factory.Dispose();

    private static (ArrangeGraph Graph, Ref<FinalUserGroup> Support, Ref<FinalUser> Anna, Ref<FinalCase> Case) Graph()
    {
        var graph = new ArrangeGraph();
        var support = graph.Add("support", new UserGroupSpec { Name = "Support" });
        var anna = graph.Add("anna", new UserSpec { Active = false, OutOfOffice = new(new(2026, 12, 24), new(2027, 1, 2), "Away"), UserGroups = { support } });
        var type = graph.Add("leave", new CaseTypeSpec { Name = "Leave request", HandledBy = { support } });
        return (graph, support, anna, graph.Add("case", new CaseSpec { Subject = "Two days off", CaseType = type, Reporter = anna }));
    }

    private async Task<JsonArray> Events(WireAccepted run)
    {
        var all = new JsonArray();
        foreach (var line in (await _http.GetStringAsync(run.Events)).Split('\n').Where(l => l.StartsWith("data: [", StringComparison.Ordinal)))
            foreach (var e in JsonNode.Parse(line[6..])!.AsArray()) all.Add(e!.DeepClone());
        return all;
    }

    [Fact]
    public async Task A_graph_comes_back_as_complete_final_objects_and_is_destroyed_again()
    {
        var (graph, support, anna, @case) = Graph();
        var arranged = (await _client.ArrangeAsync(graph, "Leave")).EnsureReady();

        var user = arranged.Get(anna);
        Assert.NotEqual(Guid.Empty, user.UserId);
        Assert.StartsWith("anna-", user.Name);
        Assert.True(user.Password.Length >= 12);
        Assert.False(user.Active);
        Assert.Equal("Away", user.OutOfOffice!.Message);
        Assert.Same(arranged.Get(support), Assert.Single(user.UserGroups));
        Assert.Same(user, Assert.Single(arranged.Get(support).Members));
        Assert.Same(user, arranged.Get(@case).Reporter);
        Assert.Equal("Two days off", arranged.Get(@case).Subject);
        Assert.Null(arranged.Get(@case).Handler);
        Assert.Equal(4, _system.Ids.Count);

        // The fake API refuses to delete something in use, so this only works in the right order.
        var destroyed = await _client.DestroyAsync(arranged);
        Assert.Equal(RunStatus.Destroyed, destroyed.Status);
        Assert.Empty(_system.Ids);
    }

    [Fact]
    public async Task The_password_reaches_the_caller_once_and_nothing_else()
    {
        var (graph, _, anna, _) = Graph();
        // An API that quotes the password in its error, on the first try.
        var tries = 0;
        _api.OnUser = (_, password) => tries++ == 0 ? new CaseApiBusyExceptionWith(password) : null;
        var arranged = await _client.ArrangeAsync(graph);
        Assert.False(arranged.Ready);
        Assert.DoesNotContain("aZ7!", string.Join(" ", arranged.Errors));
        Assert.Contains("•••", string.Join(" ", arranged.Errors));

        var again = (await _client.ArrangeAsync(graph)).EnsureReady();
        var password = again.Get(anna).Password;
        var run = _started[^1];
        Assert.DoesNotContain(password, (await Events(run)).ToJsonString());
        Assert.DoesNotContain(password, await _http.GetStringAsync($"api/arrange/{run.RunId}"));
        Assert.DoesNotContain(password, System.Text.Json.JsonSerializer.Serialize(again.ToDestroyTarget(), ArrangeJson.Options));
        using var claim = new HttpRequestMessage(HttpMethod.Post, $"api/arrange/{run.RunId}/claim") { Headers = { { Wire.ClaimHeader, run.Claim } } };
        Assert.Equal(HttpStatusCode.Conflict, (await _http.SendAsync(claim)).StatusCode);
    }

    private sealed class CaseApiBusyExceptionWith(string password) : Exception($"HTTP 400: cannot use {password}");

    [Fact]
    public async Task When_something_fails_the_rest_is_still_handed_over_and_can_be_destroyed()
    {
        var (graph, support, anna, @case) = Graph();
        _api.OnUser = (_, _) => new InvalidOperationException("HTTP 500: no users today");
        var arranged = await _client.ArrangeAsync(graph);
        Assert.Equal(RunStatus.Failed, arranged.Result.Status);
        Assert.Equal(1, _api.UserCalls); // Not retried: the user might have been made.
        Assert.StartsWith("Support-", arranged.Get(support).Name);
        Assert.Empty(arranged.Get(support).Members);
        Assert.Contains("no users today", Assert.Throws<ArrangeException>(() => arranged.Get(anna)).Message);
        Assert.Contains("needs \"anna\"", Assert.Throws<ArrangeException>(() => arranged.Get(@case)).Message);
        Assert.Equal(2, _system.Ids.Count);
        Assert.Equal(RunStatus.Destroyed, (await _client.DestroyAsync(arranged)).Status);
        Assert.Empty(_system.Ids);
    }

    [Fact]
    public async Task Only_a_safe_failure_is_retried()
    {
        _api.OnUser = (_, _) => _api.UserCalls < 3 ? new CaseApiBusyException() : null;
        (await _client.ArrangeAsync(Graph().Graph)).EnsureReady();
        Assert.Equal(3, _api.UserCalls);
        Assert.Equal([2, 3], (await Events(_started[0])).Where(e => (string)e!["event"]! == "call.retried").Select(e => (int)e!["attempt"]!));
    }

    [Fact]
    public async Task A_failed_delete_keeps_what_it_needs()
    {
        var arranged = (await _client.ArrangeAsync(Graph().Graph)).EnsureReady();
        var caseId = arranged.Result.Resources.Single(r => r.Key == "case").ExternalId;
        _api.OnDelete = id => id == caseId ? new InvalidOperationException("HTTP 423: locked") : null;
        var destroyed = await _client.DestroyAsync(arranged);
        Assert.Equal(RunStatus.Failed, destroyed.Status);
        Assert.Equal(ResourceStatus.Failed, destroyed.Resources.Single(r => r.Key == "case").Status);
        Assert.All(destroyed.Resources.Where(r => r.Key != "case"), r => Assert.Equal(ResourceStatus.Skipped, r.Status));
        Assert.Equal(4, _system.Ids.Count);
        _api.OnDelete = _ => null;
        Assert.Equal(RunStatus.Destroyed, (await _client.DestroyAsync(arranged)).Status);
    }

    private async Task<string[]> Listed() => [.. (await _http.GetFromJsonAsync<JsonObject>("api/arrange"))!["runs"]!.AsArray().Select(r => $"{r!["action"]} {r["status"]} {r["stillThere"]} {r["destroyedBy"]}".TrimEnd())];

    [Fact]
    public async Task The_list_says_what_a_later_destroy_left()
    {
        var arranged = (await _client.ArrangeAsync(Graph().Graph)).EnsureReady();
        await _client.ArrangeAsync(Graph().Graph); // Another run of the same graph stays out of it.
        Assert.Equal(["arrange ready 4", "arrange ready 4"], await Listed());

        var group = arranged.Result.Resources.Single(r => r.Key == "support").ExternalId;
        _api.OnDelete = id => id == group ? new InvalidOperationException("HTTP 423: locked") : null;
        await _client.DestroyAsync(arranged);
        Assert.Equal(["destroy failed", "arrange ready 4", $"arrange ready 1 {_started[2].RunId}"], await Listed());

        _api.OnDelete = _ => null;
        await _client.DestroyAsync(arranged);
        Assert.Equal(["destroy destroyed", "destroy failed", "arrange ready 4", $"arrange ready 0 {_started[3].RunId}"], await Listed());
    }

    [Fact]
    public async Task A_run_can_be_destroyed_by_id_and_streams_events_in_order()
    {
        await _client.ArrangeAsync(Graph().Graph, "Leave");
        var events = await Events(_started[0]);
        Assert.Equal("run.info", (string)events[0]!["event"]!);
        Assert.Equal(4, events.Count(e => (string)e!["event"]! == "arrange.item"));
        var times = events.Select(e => (double)e!["ts"]!).ToList();
        Assert.Equal(times.Order(), times);

        var answer = await _http.DeleteAsync($"api/arrange/{_started[0].RunId}");
        Assert.Equal(HttpStatusCode.Accepted, answer.StatusCode);
        var run = await answer.Content.ReadFromJsonAsync<WireAccepted>(ArrangeJson.Options);
        var result = await _http.GetFromJsonAsync<WireResult>($"api/arrange/{run!.RunId}?wait=10", ArrangeJson.Options);
        Assert.Equal(RunStatus.Destroyed, result!.Status);
        Assert.Empty(_system.Ids);
    }

    [Fact]
    public async Task Bad_requests_and_other_callers_are_refused_before_anything_is_made()
    {
        var (graph, _, _, _) = Graph();
        await _client.ArrangeAsync(graph, requestId: "same");
        Assert.Contains("already received", (await Assert.ThrowsAsync<ArrangeException>(() => _client.ArrangeAsync(graph, requestId: "same"))).Message);

        var before = _system.Ids.Count;
        async Task<string> Refused(string spec, string kind)
        {
            var body = """{"format":"resourcegraph.arrange-request","version":3,"action":"arrange","requestId":"x","scope":{"pipeline":"1"},"environment":"e","graph":{"resources":[{"key":"g","kind":"userGroup","spec":{}},{"key":"a","kind":"KIND","spec":SPEC}]}}"""
                .Replace("KIND", kind).Replace("SPEC", spec);
            var answer = await _http.PostAsync("api/arrange", new StringContent(body, System.Text.Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.BadRequest, answer.StatusCode);
            return (await answer.Content.ReadFromJsonAsync<WireProblem>(ArrangeJson.Options))!.Errors.Single();
        }
        Assert.Contains("no arranger for the kind \"team\"", await Refused("{}", "team"));
        Assert.Contains("does not fit UserSpec (at $.active)", await Refused("""{"active":"maybe"}""", "user"));
        Assert.Equal(before, _system.Ids.Count);

        Assert.Equal(HttpStatusCode.UnsupportedMediaType, (await _http.PostAsync("api/arrange", new StringContent("{}"))).StatusCode);
        using var rebound = new HttpRequestMessage(HttpMethod.Get, $"api/arrange/{_started[0].RunId}") { Headers = { Host = "evil.example" } };
        Assert.Equal(HttpStatusCode.Forbidden, (await _http.SendAsync(rebound)).StatusCode);

        async Task<bool> MayRead(string origin)
        {
            using var watch = new HttpRequestMessage(HttpMethod.Get, _started[0].Events) { Headers = { { "Origin", origin } } };
            return (await _http.SendAsync(watch)).Headers.Contains("Access-Control-Allow-Origin");
        }
        Assert.True(await MayRead("https://resourcegraph.sjoerdvanloon.nl"));
        Assert.False(await MayRead("https://evil.example"));
    }

    [Fact]
    public async Task A_graph_of_a_thousand_stays_within_its_limit()
    {
        var graph = new ArrangeGraph();
        var groups = Enumerable.Range(0, 20).Select(n => graph.Add(new UserGroupSpec())).ToList();
        for (var n = 0; n < 1_000; n++) graph.Add(new UserSpec { UserGroups = { groups[n % 20] } });
        var arranged = (await _client.ArrangeAsync(graph)).EnsureReady();
        Assert.Equal(1_020, _system.Ids.Count);
        Assert.Equal(50, arranged.Get(groups[0]).Members.Length);
        int running = 0, most = 0;
        foreach (var e in await Events(_started[0]))
            if ((string)e!["event"]! == "call.started") most = Math.Max(most, ++running);
            else if ((string)e["event"]! == "call.succeeded") running--;
        Assert.InRange(most, 1, 8);
    }
}
