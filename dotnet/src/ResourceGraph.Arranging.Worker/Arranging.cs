using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ResourceGraph.Arranging.Worker;

public sealed class ArrangingOptions
{
    /// <summary>Calls at once per run, when the request does not say.</summary>
    public int Concurrency { get; set; } = 8;
    /// <summary>Retries after an <see cref="ArrangeRetryException"/>, when the request does not say.</summary>
    public int Retries { get; set; } = 2;
    public TimeSpan RetryDelay { get; set; } = TimeSpan.FromMilliseconds(250);
    /// <summary>Runs at the same time; the rest wait in the queue.</summary>
    public int ParallelRuns { get; set; } = 4;
    /// <summary>Finished runs kept in memory. Older ones are forgotten, or read from the store when there is one.</summary>
    public int KeepRuns { get; set; } = 200;
    /// <summary>
    /// How long a run stays this worker's when it is not heard of: after that another worker marks the run as failed. It
    /// is renewed three times as often, and only while there are runs, so a database that sleeps when idle can.
    /// </summary>
    public TimeSpan Lease { get; set; } = TimeSpan.FromSeconds(30);
    /// <summary>The site that may read the event streams from a browser.</summary>
    public string WatchOrigin { get; set; } = "https://resourcegraph.sjoerdvanloon.nl";
    /// <summary>
    /// On: any computer can use the worker, with a key (<see cref="ArrangeKey"/>) in the Authorization header. Needs a
    /// store that has keys, and https in front.
    /// </summary>
    public bool RequireKeys { get; set; }
    /// <summary>
    /// Off: without <see cref="RequireKeys"/> only this computer can use the worker, because results hold passwords. Turn
    /// it on only with a check of your own, such as <c>app.MapArranging().RequireAuthorization()</c>, and https in front.
    /// </summary>
    public bool AllowRemoteCallers { get; set; }
}

public sealed class ArrangingBuilder
{
    internal ArrangingBuilder(IServiceCollection services) => Services = services;

    public IServiceCollection Services { get; }
    internal ArrangerRegistry Registry { get; } = new();

    /// <summary>Adds an arranger class; its kind comes from the spec it handles.</summary>
    public ArrangingBuilder Add<TArranger>() where TArranger : class
    {
        var handles = typeof(TArranger).GetInterfaces().Where(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IArranger<,>)).ToList();
        if (handles.Count == 0) throw new InvalidOperationException($"{typeof(TArranger).Name} does not implement IArranger<spec, final>.");
        Services.AddScoped<TArranger>();
        foreach (var i in handles)
        {
            var add = typeof(ArrangerRegistry).GetMethod(nameof(ArrangerRegistry.Add), System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
            add.MakeGenericMethod([.. i.GetGenericArguments(), typeof(TArranger)]).Invoke(Registry, System.Reflection.BindingFlags.DoNotWrapExceptions, null, null, null);
        }
        return this;
    }
}

public static class ArrangingExtensions
{
    /// <summary>Adds the background runner. Add your arrangers on what it returns.</summary>
    public static ArrangingBuilder AddArranging(this IServiceCollection services, Action<ArrangingOptions>? configure = null)
    {
        var options = new ArrangingOptions();
        configure?.Invoke(options);
        var builder = new ArrangingBuilder(services);
        services.AddSingleton(options);
        services.AddSingleton(builder.Registry);
        services.AddSingleton<ArrangeRunner>();
        services.AddSingleton<ArrangeQueue>();
        services.AddHostedService(s => s.GetRequiredService<ArrangeQueue>());
        return builder;
    }

    /// <summary>Maps POST and GET /api/arrange, the event stream, the claim and DELETE.</summary>
    public static RouteGroupBuilder MapArranging(this IEndpointRouteBuilder app)
    {
        var options = app.ServiceProvider.GetRequiredService<ArrangingOptions>();
        var keys = app.ServiceProvider.GetService<IArrangeKeys>();
        if (options.RequireKeys && keys is null) throw new InvalidOperationException("RequireKeys needs a store that has keys, such as SaveInPostgres.");
        var group = app.MapGroup("/api/arrange");
        group.AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            if (options.RequireKeys)
            {
                // A browser asks first whether it may send the key, without the key.
                if (HttpMethods.IsOptions(http.Request.Method)) return await next(context);
                IReadOnlyList<string>? rights = null;
                try
                {
                    if (ArrangeKey.FromHeader(http.Request.Headers.Authorization.ToString()) is { } key) rights = await keys!.UseAsync(ArrangeKey.Hash(key), http.RequestAborted);
                }
                catch (Exception) when (!http.RequestAborted.IsCancellationRequested)
                {
                    AllowWatching(http, options);
                    return Problem(503, "The worker cannot reach its database, so it cannot check the key. Nothing was done.");
                }
                if (rights is null)
                {
                    AllowWatching(http, options);
                    http.Response.Headers.WWWAuthenticate = "Bearer";
                    return Problem(401, "This worker needs a key in the Authorization header (\"Bearer rgk_…\"). There is none, or it is wrong, expired or revoked.");
                }
                http.Items[RightsItem] = rights;
                return await next(context);
            }
            // The host name too: otherwise a web page could reach a worker on this computer through a DNS name of its own.
            if (options.AllowRemoteCallers || IsLocal(http)) return await next(context);
            return Results.StatusCode(StatusCodes.Status403Forbidden);
        });

        group.MapPost("", async (HttpContext http, ArrangeQueue queue) =>
        {
            WireRequest? request;
            // JSON only: a form on a web page cannot send that without asking first.
            if (!http.Request.HasJsonContentType()) return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
            try { request = await JsonSerializer.DeserializeAsync<WireRequest>(http.Request.Body, ArrangeJson.Options, http.RequestAborted); }
            catch (JsonException error) { return Problem(400, $"The request is not valid JSON for this contract{(error.Path is { Length: > 1 } path ? $" (at {path})" : "")}."); }
            if (request is null) return Problem(400, "A request is one JSON object.");
            if (Missing(http, options, request.Action == ArrangeAction.Destroy ? ArrangeRights.Destroy : ArrangeRights.Run) is { } refused) return refused;
            return Accepted(http, options, await queue.AddAsync(request, http.RequestAborted));
        });

        group.MapGet("", async (HttpContext http, ArrangeQueue queue, int? limit) =>
        {
            AllowWatching(http, options);
            return Json(new { runs = await queue.ListAsync(Math.Clamp(limit ?? 50, 1, 200), http.RequestAborted) });
        });

        group.MapGet("{id}", async (string id, int? wait, ArrangeQueue queue, HttpContext http) =>
        {
            if (await queue.FindAsync(id, http.RequestAborted) is not { } run) return Results.NotFound();
            if (wait > 0) run = await queue.WaitAsync(run, TimeSpan.FromSeconds(Math.Min(wait.Value, 30)), http.RequestAborted);
            return Json(run.Result());
        });

        group.MapPost("{id}/claim", async (string id, HttpContext http, ArrangeQueue queue) =>
        {
            if (await queue.FindAsync(id, http.RequestAborted) is not { } run) return Results.NotFound();
            if (!run.Finished.IsCompleted) return Problem(409, "The run is not finished yet.");
            if (run.Restored) return Problem(409, "The worker no longer has the passwords of this run (they are never saved). Destroy the run and arrange again.");
            http.Response.Headers.CacheControl = "no-store";
            return run.TakeResult(http.Request.Headers[Wire.ClaimHeader]) is { } result ? Json(result) : Problem(409, "The claim is wrong, or the result was already collected.");
        });

        group.MapDelete("{id}", async (string id, ArrangeQueue queue, HttpContext http) =>
        {
            if (Missing(http, options, ArrangeRights.Destroy) is { } refused) return refused;
            if (await queue.FindAsync(id, http.RequestAborted) is not { } run) return Results.NotFound();
            var request = new WireRequest { Action = ArrangeAction.Destroy, RequestId = $"req-{Guid.NewGuid():N}", Name = Cut($"Destroy {run.Request.Name ?? run.Request.RequestId}"), Scope = run.Request.Scope, Environment = run.Request.Environment, Target = new WireTarget(RunId: id) };
            return Accepted(http, options, await queue.AddAsync(request, http.RequestAborted));
        });

        group.MapGet("{id}/events", async (string id, HttpContext http, ArrangeQueue queue, IHostApplicationLifetime lifetime) =>
        {
            AllowWatching(http, options);
            if (await queue.FindAsync(id, http.RequestAborted) is not { } run)
            {
                http.Response.StatusCode = 404;
                return;
            }
            http.Response.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-store";
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted, lifetime.ApplicationStopping);
            try
            {
                // After a reconnect the browser says what it last saw; send only what it missed.
                var from = int.TryParse(http.Request.Headers["Last-Event-ID"], out var last) ? last : 0;
                await http.Response.Body.FlushAsync(stop.Token);
                await foreach (var (id2, lines) in run.ReadEvents(from, stop.Token))
                {
                    await http.Response.WriteAsync($"id: {id2}\ndata: [{string.Join(",", lines)}]\n\n", stop.Token);
                    await http.Response.Body.FlushAsync(stop.Token);
                }
                // Another worker still has this run: closing without "end" makes the browser come back for the rest.
                if (!run.Restored || run.Finished.IsCompleted) await http.Response.WriteAsync("event: end\ndata: {}\n\n", stop.Token);
            }
            catch (OperationCanceledException) { }
        });

        foreach (var watched in new[] { "", "{id}/events" })
            group.MapMethods(watched, [HttpMethods.Options], (HttpContext http) =>
            {
                AllowWatching(http, options);
                return Results.NoContent();
            });
        return group;
    }

    private const string RightsItem = "ResourceGraph.Arranging.Rights";

    /// <summary>The answer when the caller's key does not have this right, or null when it may go on.</summary>
    private static IResult? Missing(HttpContext http, ArrangingOptions options, string right)
    {
        if (!options.RequireKeys || http.Items[RightsItem] is IReadOnlyList<string> rights && rights.Contains(right)) return null;
        return Problem(403, $"This key does not have the right \"{right}\".");
    }

    /// <summary>
    /// Maps GET /api/health for anyone: {service, ready, status} and nothing else. It asks the database at most once per
    /// 15 seconds. Don't let a host check it all the time: that keeps a database awake that would sleep when idle.
    /// </summary>
    public static IEndpointConventionBuilder MapArrangingHealth(this IEndpointRouteBuilder app, string service)
    {
        var store = app.ServiceProvider.GetService<IRunStore>();
        var one = new SemaphoreSlim(1, 1);
        var (ready, until) = (false, 0L);
        return app.MapGet("/api/health", async (HttpContext http) =>
        {
            await one.WaitAsync(http.RequestAborted);
            try
            {
                if (Environment.TickCount64 >= until)
                {
                    using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    try
                    {
                        if (store is not null) await store.PingAsync(limit.Token).WaitAsync(limit.Token);
                        ready = true;
                    }
                    catch (Exception) { ready = false; }
                    until = Environment.TickCount64 + 15_000;
                }
            }
            finally { one.Release(); }
            http.Response.Headers.CacheControl = "no-store";
            return Json(new { service, ready, status = ready ? "ready" : "unavailable" }, ready ? 200 : 503);
        });
    }

    private static IResult Accepted(HttpContext http, ArrangingOptions options, (ArrangeQueue.Refusal? Refused, ArrangeRun? Run) added)
    {
        if (added.Refused is { } refused) return Problem(refused.Status, [.. refused.Errors]);
        var run = added.Run!;
        var events = $"{http.Request.Scheme}://{http.Request.Host}{http.Request.PathBase}/api/arrange/{run.Id}/events";
        return Json(new WireAccepted(run.Id, run.Status, run.Claim, events, $"{options.WatchOrigin}/#runs/live/{Uri.EscapeDataString(events)}"), 202);
    }

    private static string Cut(string name) => name.Length > 120 ? name[..120] : name;

    private static bool IsLocal(HttpContext http)
    {
        var address = http.Connection.RemoteIpAddress;
        return (address is null || IPAddress.IsLoopback(address)) && IsLocalHost(http.Request.Host.Host);
    }

    private static bool IsLocalHost(string host) => host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || IPAddress.TryParse(host.Trim('[', ']'), out var ip) && IPAddress.IsLoopback(ip);

    /// <summary>Only the events and the list of runs are open to a browser page, and only to Resource Graph: they hold no secrets.</summary>
    private static void AllowWatching(HttpContext http, ArrangingOptions options)
    {
        var origin = http.Request.Headers.Origin.ToString();
        http.Response.Headers.Vary = "Origin";
        if (origin != options.WatchOrigin && !(Uri.TryCreate(origin, UriKind.Absolute, out var uri) && IsLocalHost(uri.Host))) return;
        http.Response.Headers.AccessControlAllowOrigin = origin;
        http.Response.Headers.AccessControlAllowMethods = "GET, OPTIONS";
        http.Response.Headers.AccessControlAllowHeaders = "Authorization, Last-Event-ID, Cache-Control";
        http.Response.Headers["Access-Control-Allow-Private-Network"] = "true";
    }

    private static IResult Json<T>(T value, int status = 200) => Results.Json(value, ArrangeJson.Options, statusCode: status);

    private static IResult Problem(int status, params string[] errors) => Json(new WireProblem(errors), status);
}

/// <summary>The runs: waiting, running and finished. Without a store a restart forgets them (what they made stays).</summary>
internal sealed class ArrangeQueue(ArrangerRegistry registry, ArrangeRunner runner, ArrangingOptions options, ILogger<ArrangeQueue> log, IRunStore? store = null) : BackgroundService
{
    private readonly Channel<ArrangeRun> _waiting = Channel.CreateUnbounded<ArrangeRun>();
    private readonly ConcurrentDictionary<string, ArrangeRun> _runs = [];
    private readonly Lock _adding = new();
    /// <summary>Unfinished runs of another worker were seen, so look whether that worker is still there.</summary>
    private volatile bool _others;

    public sealed record Refusal(int Status, IReadOnlyList<string> Errors);

    public async Task<ArrangeRun?> FindAsync(string id, CancellationToken ct)
    {
        if (_runs.GetValueOrDefault(id) is { } run) return run;
        if (store is null || await store.FindAsync(id, ct) is not { } saved) return null;
        var restored = new ArrangeRun(saved, store);
        if (!restored.Finished.IsCompleted) _others = true;
        return restored;
    }

    /// <summary>The run when it ends, or as it is after <paramref name="longest"/>.</summary>
    public async Task<ArrangeRun> WaitAsync(ArrangeRun run, TimeSpan longest, CancellationToken ct)
    {
        var enough = Task.Delay(longest, ct);
        // Another worker has it, so only the store says when it ends.
        while (run is { Restored: true, Finished.IsCompleted: false } && await Task.WhenAny(enough, Task.Delay(1_000, ct)) != enough)
            run = await FindAsync(run.Id, ct) ?? run;
        await Task.WhenAny(run.Finished, enough);
        return run;
    }

    public async Task<IReadOnlyList<RunSummary>> ListAsync(int limit, CancellationToken ct)
    {
        if (store is not null)
        {
            var saved = await store.ListAsync(limit, ct);
            if (saved.Any(r => r.Status is RunStatus.Queued or RunStatus.Running && !_runs.ContainsKey(r.RunId))) _others = true;
            return saved;
        }
        var destroys = _runs.Values.Where(r => r.Destroys is not null).ToLookup(r => r.Destroys);
        return [.. _runs.Values.OrderByDescending(r => r.CreatedAt).Take(limit).Select(r => r.Summary(destroys[r.Id]))];
    }

    /// <summary>Checks the request completely before anything is made, saves it, then queues it.</summary>
    public async Task<(Refusal? Refused, ArrangeRun? Run)> AddAsync(WireRequest request, CancellationToken ct)
    {
        if (Wire.Check(request) is { Count: > 0 } errors) return (new(400, errors), null);
        List<RunItem>? items;
        Refusal? refused;
        if (request.Action == ArrangeAction.Arrange) refused = ToArrange(request, out items);
        else if (request.Target!.RunId is { } id) refused = ToDestroy(id, await FindAsync(id, ct), out items);
        else refused = ToDestroy(request.Target.Resources!, out items);
        if (refused is not null) return (refused, null);

        var run = new ArrangeRun(request, items!, store);
        // A client that sends the resources does not say which run made them, so look that up.
        if (run.Destroying)
            run.Destroys = request.Target!.RunId ?? _runs.Values.Where(r => r.Request.Environment == request.Environment && r.Made(run.Items)).MaxBy(r => r.CreatedAt)?.Id;
        var twice = new Refusal(409, [$"The request \"{request.RequestId}\" was already received; use another id."]);
        lock (_adding)
        {
            if (_runs.Values.Any(r => r.Request.RequestId == request.RequestId)) return (twice, null);
            _runs[run.Id] = run;
            Trim();
        }
        if (store is not null)
        {
            var added = false;
            try
            {
                if (run.Destroying) run.Destroys ??= await store.MadeByAsync(request.Environment, [.. run.Items.Select(i => i.Saved())], ct);
                // Not cancelled with the request: then it would be unclear whether the run is there.
                added = await store.AddAsync(run.Saved(), [.. run.Items.Select(i => i.Saved())], CancellationToken.None);
                if (!added) return (twice, null);
            }
            catch (Exception error)
            {
                log.LogError("A run could not be saved, so it was refused ({Type}: {Error})", error.GetType().Name, error.Message);
                return (new(503, ["The worker cannot reach its database, so it did not start this run. Nothing was made."]), null);
            }
            finally
            {
                if (!added) _runs.TryRemove(run.Id, out _);
            }
        }
        _waiting.Writer.TryWrite(run);
        return (null, run);
    }

    /// <summary>Opens the store before the first request, and ends the runs the last worker stopped in.</summary>
    public override async Task StartAsync(CancellationToken ct)
    {
        if (store is not null)
        {
            await store.OpenAsync(options.Lease, ct);
            await TakeOverAsync(store, ct);
        }
        await base.StartAsync(ct);
    }

    /// <summary>Ends the runs a worker stopped in.</summary>
    private async Task TakeOverAsync(IRunStore from, CancellationToken ct)
    {
        _others = false;
        var (abandoned, others) = await from.TakeOverAsync([.. _runs.Keys], ct);
        if (others) _others = true;
        foreach (var id in abandoned)
        {
            if (await from.FindAsync(id, ct) is not { } saved) continue;
            // Not resumed: the caller is gone, and so are the passwords made so far.
            await runner.CloseAsync(new ArrangeRun(saved, from));
            log.LogWarning("Run {Run} was not finished when its worker stopped; it is now marked as failed", id);
        }
    }

    /// <summary>
    /// Keeps this worker's runs its own, ends those of a worker that is gone, and cleans up once a day. Without runs it
    /// leaves the database alone.
    /// </summary>
    private async Task KeepAsync(IRunStore kept, CancellationToken stopping)
    {
        var clean = 0L;
        using var timer = new PeriodicTimer(options.Lease / 3);
        do
        {
            try
            {
                var mine = _runs.Values.Where(r => !r.Finished.IsCompleted || r is { Unsaved: true, Lost: false }).ToList();
                if (mine.Count > 0) await kept.RenewAsync([.. mine.Select(r => r.Id)], stopping);
                // The database was away when these ended.
                foreach (var run in mine.Where(r => r.Finished.IsCompleted)) await runner.TrySaveAsync(run);
                if (_others) await TakeOverAsync(kept, stopping);
                if (Environment.TickCount64 < clean) continue;
                if (await kept.CleanAsync(stopping) is > 0 and var gone) log.LogInformation("{Count} old runs were deleted from the database", gone);
                clean = Environment.TickCount64 + (long)TimeSpan.FromDays(1).TotalMilliseconds;
            }
            catch (Exception error) when (!stopping.IsCancellationRequested)
            {
                log.LogWarning("The worker could not keep up its runs in the database ({Type}: {Error}); it tries again", error.GetType().Name, error.Message);
            }
        }
        while (await timer.WaitForNextTickAsync(stopping));
    }

    private Refusal? Unknown(IEnumerable<string> kinds) => kinds.Distinct().Where(k => registry.Find(k) is null).ToList() is { Count: > 0 } unknown
        ? new(400, [.. unknown.Select(k => $"This worker has no arranger for the kind \"{k}\"; it has {string.Join(", ", registry.Kinds.Order())}.")]) : null;

    private Refusal? ToArrange(WireRequest request, out List<RunItem>? items)
    {
        items = null;
        var resources = request.Graph!.Resources;
        if (Unknown(resources.Select(r => r.Kind)) is { } unknown) return unknown;
        var errors = new List<string>();
        foreach (var r in resources)
            try { r.Spec.Deserialize(registry.Find(r.Kind)!.Map.SpecType, ArrangeJson.Options); }
            catch (JsonException error) { errors.Add($"The spec of \"{r.Key}\" does not fit {registry.Find(r.Kind)!.Map.SpecType.Name}{(error.Path is { Length: > 1 } path ? $" (at {path})" : "")}."); }
        if (errors.Count > 0) return new(400, errors);
        items = [.. resources.Select(r => new RunItem { Key = r.Key, Kind = r.Kind, Arranger = registry.Find(r.Kind)!, Needs = r.Needs?.Distinct().ToList() ?? [], Spec = r.Spec })];
        return null;
    }

    private Refusal? ToDestroy(string runId, ArrangeRun? run, out List<RunItem>? items)
    {
        items = null;
        if (run is not { Destroying: false } made) return new(400, [$"There is no arrange run \"{runId}\" here; send the resources instead."]);
        if (!made.Finished.IsCompleted) return new(409, [$"The run \"{runId}\" is not finished yet."]);
        var there = made.Items.Where(i => i.Status == ResourceStatus.Created).ToList();
        if (there.Count == 0) return new(400, ["There is nothing to destroy: the run made nothing."]);
        return ToDestroy([.. there.Select(i => new WireTargetResource(i.Key, i.Kind, i.Needs, i.Set!, i.Name, i.ExternalId))], out items);
    }

    private Refusal? ToDestroy(IReadOnlyList<WireTargetResource> targets, out List<RunItem>? items)
    {
        items = null;
        if (Unknown(targets.Select(t => t.Kind)) is { } unknown) return unknown;
        var errors = new List<string>();
        var list = new List<RunItem>();
        foreach (var t in targets)
        {
            var arranger = registry.Find(t.Kind)!;
            try
            {
                var final = arranger.Map.FromSet(t.Set);
                var id = arranger.Map.Id;
                if (arranger.Map.Missing(final).Contains(id.Property.Name)) errors.Add($"\"{t.Key}\" has no \"{id.JsonName}\", so it cannot be found.");
                list.Add(new RunItem { Key = t.Key, Kind = t.Kind, Arranger = arranger, Needs = t.Needs?.Distinct().ToList() ?? [], Name = t.Name, ExternalId = id.Property.GetValue(final)?.ToString(), Final = final, Set = arranger.Map.ReadSet(final, includeSecrets: false) });
            }
            catch (JsonException) { errors.Add($"The values of \"{t.Key}\" do not fit {arranger.Map.FinalType.Name}."); }
        }
        if (errors.Count > 0) return new(400, errors);
        items = list;
        return null;
    }

    /// <summary>Forgets the oldest finished runs.</summary>
    private void Trim()
    {
        foreach (var old in _runs.Values.Where(r => r.Finished.IsCompleted).OrderByDescending(r => r.EndedAt).Skip(options.KeepRuns)) _runs.TryRemove(old.Id, out _);
    }

    protected override async Task ExecuteAsync(CancellationToken stopping)
    {
        // Not with stopping: the calls in flight are still finished, and until then the runs are this worker's.
        using var ended = new CancellationTokenSource();
        var keeping = store is null ? Task.CompletedTask : Task.Run(() => KeepAsync(store, ended.Token), CancellationToken.None);
        await Task.WhenAll(Enumerable.Range(0, Math.Max(1, options.ParallelRuns)).Select(async _ =>
        {
            try
            {
                await foreach (var run in _waiting.Reader.ReadAllAsync(stopping))
                {
                    log.LogInformation("Run {Run} starts: {Action}, {Count} resources, request {Request}", run.Id, run.Request.Action, run.Items.Count, run.Request.RequestId);
                    await runner.RunAsync(run, stopping);
                    log.LogInformation("Run {Run} ended: {Status}", run.Id, run.Status);
                }
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested) { }
        }));
        await ended.CancelAsync();
        try { await keeping; }
        catch (OperationCanceledException) { }
    }
}
