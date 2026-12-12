using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ResourceGraph.Arranging;

// Contract version 3, as in src/core/arrange/typed.ts and public/schemas/arrange-request.v3.json and -result.v3.json.

public enum ArrangeAction { Arrange, Destroy }

public enum RunStatus { Queued, Running, Ready, Failed, Destroyed }

/// <summary>Skipped: something it needs failed (or, when destroying, something that uses it is still there).</summary>
public enum ResourceStatus { Created, Deleted, Failed, Skipped }

public sealed record ArrangeScope(string Pipeline, string? Suite = null, string? Test = null);

public sealed record ArrangeOptions(int? Concurrency = null, int? Retries = null);

public sealed record WireResource(string Key, string Kind, IReadOnlyList<string>? Needs, JsonObject Spec);

public sealed record WireGraph(IReadOnlyList<WireResource> Resources);

public sealed record WireTargetResource(string Key, string Kind, IReadOnlyList<string>? Needs, JsonObject Set, string? Name = null, string? ExternalId = null);

public sealed record WireTarget(string? RunId = null, IReadOnlyList<WireTargetResource>? Resources = null);

public sealed record WireRequest
{
    public string Format { get; init; } = Wire.RequestFormat;
    public int Version { get; init; } = Wire.Version;
    public required ArrangeAction Action { get; init; }
    public required string RequestId { get; init; }
    public string? Name { get; init; }
    public required ArrangeScope Scope { get; init; }
    public required string Environment { get; init; }
    public ArrangeOptions? Options { get; init; }
    public WireGraph? Graph { get; init; }
    public WireTarget? Target { get; init; }
}

public sealed record WireResultResource
{
    public required string Key { get; init; }
    public required string Kind { get; init; }
    public required ResourceStatus Status { get; init; }
    public IReadOnlyList<string>? Needs { get; init; }
    public string? Name { get; init; }
    public string? ExternalId { get; init; }
    public JsonObject? Set { get; init; }
    public IReadOnlyList<string>? Secrets { get; init; }
    public string? Error { get; init; }
}

public sealed record WireResult
{
    public string Format { get; init; } = Wire.ResultFormat;
    public int Version { get; init; } = Wire.Version;
    public required ArrangeAction Action { get; init; }
    public required string RequestId { get; init; }
    public required string RunId { get; init; }
    public string? Name { get; init; }
    public required RunStatus Status { get; init; }
    public DateTimeOffset? StartedAt { get; init; }
    public DateTimeOffset? EndedAt { get; init; }
    public required IReadOnlyList<WireResultResource> Resources { get; init; }
}

/// <summary>The answer to a request: it is queued. <c>Claim</c> collects the result with its secrets, once.</summary>
public sealed record WireAccepted(string RunId, RunStatus Status, string Claim, string Events, string Watch);

public sealed record WireProblem(IReadOnlyList<string> Errors);

public static partial class Wire
{
    public const string RequestFormat = "resourcegraph.arrange-request";
    public const string ResultFormat = "resourcegraph.arrange-result";
    public const int Version = 3;
    public const int MaxResources = 10_000;
    public const string ClaimHeader = "X-Arrange-Claim";

    [GeneratedRegex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$", RegexOptions.CultureInvariant)]
    private static partial Regex Id();

    [GeneratedRegex("secret|token|password|passwd|apikey|api_key|authorization|credential", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SecretName();

    public static bool IsId(string? value) => value is not null && !value.EndsWith('\n') && Id().IsMatch(value);

    /// <summary>The keys a spec links to, anywhere in it.</summary>
    public static IReadOnlyList<string> LinksIn(JsonNode? node)
    {
        var keys = new List<string>();
        Walk(node, "", (_, name, value) =>
        {
            if (name == ArrangeJson.RefName && value is JsonValue v && v.TryGetValue(out string? key) && !keys.Contains(key)) keys.Add(key);
        });
        return keys;
    }

    /// <summary>Checks a request the way the site does (typed.ts, parseTypedRequest), with the problems as sentences.</summary>
    public static IReadOnlyList<string> Check(WireRequest request)
    {
        var errors = new List<string>();
        if (request.Format != RequestFormat || request.Version != Version) return [$"This is not a version {Version} arrange request."];
        if (!IsId(request.RequestId)) errors.Add("\"requestId\" must be 1 to 100 letters, digits, \".\", \"_\", \":\" or \"-\".");
        if (request.Name is { Length: 0 or > 120 }) errors.Add("\"name\" must be 1 to 120 characters.");
        if (!IsId(request.Environment)) errors.Add("\"environment\" must name a test environment (\"test-03\").");
        if (request.Scope is null || !IsId(request.Scope.Pipeline)) errors.Add("\"scope\" must say at least which pipeline: { \"pipeline\": \"482\" }.");
        if (request.Options?.Concurrency is < 1 or > 64) errors.Add("\"options.concurrency\" must be from 1 to 64.");
        if (request.Options?.Retries is < 0 or > 10) errors.Add("\"options.retries\" must be from 0 to 10.");
        if (request.Action == ArrangeAction.Arrange)
            CheckResources("graph.resources", request.Graph?.Resources?.Select(r => new Item(r?.Key, r?.Kind, r?.Needs, r?.Spec)).ToList(), "spec", errors);
        else if (request.Target?.RunId is null)
            CheckResources("target.resources", request.Target?.Resources?.Select(r => new Item(r?.Key, r?.Kind, r?.Needs, r?.Set)).ToList(), "set", errors);
        return errors;
    }

    private sealed record Item(string? Key, string? Kind, IReadOnlyList<string>? Needs, JsonObject? Body);

    private static void CheckResources(string field, List<Item>? list, string body, List<string> errors)
    {
        if (list is not { Count: > 0 }) { errors.Add($"\"{field}\" must be a list with at least one resource."); return; }
        if (list.Count > MaxResources) { errors.Add($"\"{field}\" holds {list.Count} resources; the most is {MaxResources}."); return; }
        var before = errors.Count;
        var keys = new HashSet<string>();
        for (var i = 0; i < list.Count; i++)
        {
            var r = list[i];
            if (!IsId(r.Key)) errors.Add($"\"{field}[{i}].key\" must be 1 to 100 letters, digits, \".\", \"_\", \":\" or \"-\".");
            else if (!keys.Add(r.Key!)) errors.Add($"The key \"{r.Key}\" is used twice.");
            if (!IsId(r.Kind)) errors.Add($"\"{field}[{i}].kind\" must name a kind (\"user\").");
            if (r.Body is null) errors.Add($"\"{field}[{i}].{body}\" must be an object.");
        }
        if (errors.Count > before) return;
        foreach (var r in list)
        {
            var needs = r.Needs ?? [];
            if (body == "spec")
            {
                errors.AddRange(needs.Where(n => !keys.Contains(n)).Select(n => $"\"{r.Key}\" needs \"{n}\", which is not in the graph."));
                errors.AddRange(LinksIn(r.Body).Where(l => !needs.Contains(l)).Select(l => $"\"{r.Key}\" links to \"{l}\", which is not in its \"needs\"."));
            }
            Walk(r.Body, $"{r.Key}.{body}", (path, name, _) =>
            {
                if (SecretName().IsMatch(name)) errors.Add($"\"{path}.{name}\" looks like a secret; a request never carries secrets (the worker makes them).");
            });
        }
        if (Cycle(list) is { } stuck) errors.Add($"These need each other, so none can go first: {string.Join(", ", stuck)}.");
    }

    /// <summary>The keys that never become free when everything without open needs is taken away, or null.</summary>
    private static List<string>? Cycle(List<Item> list)
    {
        var keys = list.Select(r => r.Key!).ToHashSet();
        var open = list.ToDictionary(r => r.Key!, r => (r.Needs ?? []).Where(keys.Contains).ToHashSet());
        var users = new Dictionary<string, List<string>>();
        foreach (var (key, needs) in open)
            foreach (var n in needs) (users.TryGetValue(n, out var l) ? l : users[n] = []).Add(key);
        var free = new Queue<string>(open.Where(o => o.Value.Count == 0).Select(o => o.Key));
        var done = 0;
        while (free.TryDequeue(out var key))
        {
            done++;
            foreach (var user in users.GetValueOrDefault(key) ?? [])
                if (open[user].Remove(key) && open[user].Count == 0) free.Enqueue(user);
        }
        return done == list.Count ? null : [.. open.Where(o => o.Value.Count > 0).Select(o => o.Key).Take(5)];
    }

    private static void Walk(JsonNode? node, string path, Action<string, string, JsonNode?> visit)
    {
        if (node is JsonArray array) for (var i = 0; i < array.Count; i++) Walk(array[i], $"{path}[{i}]", visit);
        else if (node is JsonObject o)
            foreach (var (name, value) in o)
            {
                visit(path, name, value);
                Walk(value, $"{path}.{name}", visit);
            }
    }
}
