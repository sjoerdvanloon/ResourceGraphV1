using System.Net;
using System.Net.Http.Json;

namespace ResourceGraph.Arranging;

/// <summary>Where the runs of this client belong.</summary>
public sealed record ArrangeClientOptions(string Environment, ArrangeScope Scope)
{
    public ArrangeOptions? Options { get; init; }

    /// <summary>Called as soon as the worker has the request, with the link that opens the live view.</summary>
    public Action<WireAccepted>? Started { get; init; }
}

/// <summary>
/// Sends graphs to a worker and waits for them. The HttpClient's BaseAddress is the worker; for a worker that needs a key,
/// set it on the HttpClient: <c>http.DefaultRequestHeaders.Authorization = new("Bearer", key)</c>.
/// </summary>
public sealed class ArrangeClient(HttpClient http, ArrangeClientOptions options)
{
    private const int WaitSeconds = 20;

    /// <summary>
    /// Arranges the graph. It also returns when something failed: use <see cref="Arranged.EnsureReady"/> to stop there,
    /// after destroying what was made.
    /// </summary>
    public async Task<Arranged> ArrangeAsync(ArrangeGraph graph, string? name = null, string? requestId = null, CancellationToken ct = default)
    {
        var request = NewRequest(ArrangeAction.Arrange, name, requestId) with { Graph = graph.ToWire() };
        return new Arranged(graph, await RunAsync(request, ct));
    }

    /// <summary>Destroys what a run made: what uses something goes before it. Works after a worker restart too.</summary>
    public async Task<WireResult> DestroyAsync(Arranged arranged, CancellationToken ct = default)
    {
        var target = arranged.ToDestroyTarget();
        if (target.Resources is not { Count: > 0 }) throw new ArrangeException("There is nothing to destroy: the run made nothing.");
        return await RunAsync(NewRequest(ArrangeAction.Destroy, $"Destroy {arranged.Result.Name ?? arranged.RunId}", null) with { Target = target }, ct);
    }

    private WireRequest NewRequest(ArrangeAction action, string? name, string? requestId) => new()
    {
        Action = action,
        RequestId = requestId ?? $"req-{Guid.NewGuid():N}",
        Name = name is { Length: > 120 } ? name[..120] : name,
        Scope = options.Scope,
        Environment = options.Environment,
        Options = options.Options,
    };

    private async Task<WireResult> RunAsync(WireRequest request, CancellationToken ct)
    {
        using var sent = await http.PostAsJsonAsync("api/arrange", request, ArrangeJson.Options, ct);
        var accepted = await ReadAsync<WireAccepted>(sent, ct);
        options.Started?.Invoke(accepted);
        while (true)
        {
            using var answer = await http.GetAsync($"api/arrange/{accepted.RunId}?wait={WaitSeconds}", ct);
            if ((await ReadAsync<WireResult>(answer, ct)).Status is not (RunStatus.Queued or RunStatus.Running)) break;
        }
        using var claim = new HttpRequestMessage(HttpMethod.Post, $"api/arrange/{accepted.RunId}/claim");
        claim.Headers.Add(Wire.ClaimHeader, accepted.Claim);
        using var claimed = await http.SendAsync(claim, ct);
        return await ReadAsync<WireResult>(claimed, ct);
    }

    private static async Task<T> ReadAsync<T>(HttpResponseMessage response, CancellationToken ct)
    {
        if (response.IsSuccessStatusCode) return await response.Content.ReadFromJsonAsync<T>(ArrangeJson.Options, ct) ?? throw new ArrangeException("The worker sent an empty answer.");
        var reasons = response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden or HttpStatusCode.Conflict or HttpStatusCode.ServiceUnavailable && response.Content.Headers.ContentType?.MediaType == "application/json"
            ? (await response.Content.ReadFromJsonAsync<WireProblem>(ArrangeJson.Options, ct))?.Errors : null;
        throw new ArrangeException(reasons is { Count: > 0 } ? $"The worker refused the request. {string.Join(" ", reasons)}" : $"The worker answered {(int)response.StatusCode} {response.ReasonPhrase}.");
    }
}
