using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ResourceGraph.Arranging.Worker;

/// <summary>
/// Runs one graph: everything at once that can be, each resource as soon as what it waits for is done. An arrange waits
/// for what a resource needs; a destroy waits for what uses it.
/// </summary>
internal sealed partial class ArrangeRunner(IServiceScopeFactory scopes, ArrangingOptions options, ILogger<ArrangeRunner> log)
{
    [GeneratedRegex("([a-z0-9])([A-Z])")]
    private static partial Regex WordBreak();

    public async Task RunAsync(ArrangeRun run, CancellationToken stopping)
    {
        run.Start();
        var request = run.Request;
        var concurrency = request.Options?.Concurrency ?? options.Concurrency;
        var waitsFor = run.Items.ToDictionary(i => i.Key, i => i.Needs.Where(run.ByKey.ContainsKey).ToList());
        if (run.Destroying) waitsFor = Reverse(waitsFor);
        var waves = Waves(waitsFor);

        run.Emit("run.info", ("name", request.Name ?? request.RequestId), ("source", "recorded"), ("concurrency", concurrency), ("action", run.Destroying ? "destroy" : "arrange"), ("request", request.RequestId), ("suite", request.Scope.Suite));
        foreach (var i in run.Items) run.Emit("resource.discovered", ("id", i.Key), ("type", i.Kind), ("label", i.Name ?? i.Key), ("state", run.Destroying ? "done" : null));
        foreach (var i in run.Items)
            foreach (var need in i.Needs.Where(run.ByKey.ContainsKey)) run.Emit("edge.added", ("from", i.Key), ("to", need), ("kind", "depends"));
        await TrySaveAsync(run);

        using var slots = new SemaphoreSlim(concurrency);
        var done = run.Items.ToDictionary(i => i.Key, _ => new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously));
        await Task.WhenAll(run.Items.Select(async item =>
        {
            var ok = false;
            try
            {
                string? blocker = null;
                foreach (var key in waitsFor[item.Key])
                    if (!await done[key].Task) blocker ??= key;
                if (blocker is not null) Skip(run, item, run.Destroying ? $"\"{blocker}\" still uses it" : $"it needs \"{blocker}\", which was not made");
                else ok = await CallAsync(run, item, waves[item.Key], slots, stopping);
            }
            catch (OperationCanceledException) when (stopping.IsCancellationRequested)
            {
                Skip(run, item, "the worker stopped");
            }
            finally
            {
                done[item.Key].SetResult(ok);
            }
        }));
        await EndAsync(run);
    }

    /// <summary>Ends a run the worker stopped in: says what was made, what may have been made and what was not.</summary>
    public async Task CloseAsync(ArrangeRun run)
    {
        foreach (var item in run.Items.Where(i => i.Status is null))
        {
            if (!item.Started)
            {
                Skip(run, item, "the worker stopped");
                continue;
            }
            run.Emit("call.failed", ("call", CallId(item)), ("error", Unclear));
            Settle(run, item, ResourceStatus.Failed, Unclear);
        }
        await EndAsync(run);
    }

    /// <summary>The end is worth waiting for: a database that is away for a moment should not cost the run its result.</summary>
    private async Task EndAsync(ArrangeRun run)
    {
        run.Finish();
        for (var attempt = 1; !await TrySaveAsync(run) && !run.Lost && attempt < 5; attempt++) await Task.Delay(options.RetryDelay * attempt);
        run.Complete();
    }

    private const string Unclear = "the worker stopped during this call, so it may or may not have been done";

    private static string CallId(RunItem item) => $"c-{item.Key}";

    /// <summary>False when it was not saved, or when the run is no longer this worker's.</summary>
    public async Task<bool> TrySaveAsync(ArrangeRun run)
    {
        try
        {
            var lost = run.Lost;
            await run.SaveAsync();
            if (run.Lost && !lost) log.LogWarning("Run {Run} was ended by another worker; this one makes nothing more in it", run.Id);
            return !run.Lost;
        }
        catch (Exception error)
        {
            log.LogError("Run {Run} could not be saved ({Type}: {Error}); it is tried again with the next change", run.Id, error.GetType().Name, run.Clean(error.Message));
            return false;
        }
    }

    private async Task<bool> CallAsync(ArrangeRun run, RunItem item, int wave, SemaphoreSlim slots, CancellationToken stopping)
    {
        run.Emit("resource.ready", ("id", item.Key));
        await slots.WaitAsync(stopping);
        try
        {
            var kind = Words(item.Kind);
            var call = CallId(item);
            run.Emit("call.started", ("call", call), ("resource", item.Key), ("label", item.Name ?? item.Key), ("operation", $"{(run.Destroying ? "delete" : "create")}{kind.Replace(" ", "")}"), ("collection", kind),
                ("attrs", new JsonObject { ["node"] = item.Key, ["kind"] = item.Kind, ["wave"] = wave.ToString() }), ("action", run.Destroying ? "delete" : null));
            // On record before anything is made, so a crash cannot leave something behind that nobody knows of.
            item.Started = true;
            run.Touch(item);
            if (!await TrySaveAsync(run))
            {
                var problem = $"the run could not be saved, so this was not {(run.Destroying ? "deleted" : "made")}";
                run.Emit("call.failed", ("call", call), ("error", problem));
                Settle(run, item, ResourceStatus.Failed, problem);
                return false;
            }
            var retries = run.Request.Options?.Retries ?? options.Retries;
            for (var attempt = 1; ; attempt++)
            {
                try
                {
                    await (run.Destroying ? DeleteAsync(run, item, stopping) : CreateAsync(run, item, stopping));
                    run.Emit("call.succeeded", ("call", call));
                    Settle(run, item, run.Destroying ? ResourceStatus.Deleted : ResourceStatus.Created, null);
                    await TrySaveAsync(run);
                    return true;
                }
                catch (ArrangeRetryException error) when (attempt <= retries && !stopping.IsCancellationRequested)
                {
                    run.Emit("call.retried", ("call", call), ("attempt", attempt + 1), ("error", run.Clean(error.Message)));
                    await Task.Delay(options.RetryDelay * attempt, stopping);
                }
                catch (Exception error)
                {
                    var text = run.Clean(error is OperationCanceledException ? "the worker stopped or the call was cancelled, so it may or may not be there" : error.Message);
                    // The type and the cleaned text only: an exception may quote the request it sent, password included.
                    log.LogWarning("Run {Run}: {Key} ({Kind}) failed with {Type}: {Error}", run.Id, item.Key, item.Kind, error.GetType().Name, text);
                    run.Emit("call.failed", ("call", call), ("error", text));
                    Settle(run, item, ResourceStatus.Failed, text);
                    await TrySaveAsync(run);
                    return false;
                }
            }
        }
        finally
        {
            slots.Release();
        }
    }

    private async Task CreateAsync(ArrangeRun run, RunItem item, CancellationToken stopping)
    {
        await using var scope = scopes.CreateAsyncScope();
        var map = item.Arranger!.Map;
        var context = Context(run, item, stopping);
        var final = await item.Arranger.Create(scope.ServiceProvider, item.Spec!, context);
        foreach (var secret in map.Sets.Where(s => s.Secret))
            if (secret.Property.GetValue(final) is string value) run.Secret(value);
        if (map.Missing(final) is { Count: > 0 } missing)
        {
            // It was made, but the caller could not use it. Don't leave it behind unnoticed.
            var problem = $"the arranger for \"{item.Kind}\" left {string.Join(", ", missing)} empty";
            try { await item.Arranger.Delete(scope.ServiceProvider, final, context); }
            catch (Exception error) { throw new InvalidOperationException($"{problem}, and what it made could not be deleted: {error.Message}"); }
            throw new InvalidOperationException($"{problem}; what it made was deleted again");
        }
        item.ExternalId = map.Id.Property.GetValue(final)?.ToString();
        item.Name = map.NameOf(item.Spec, final) ?? item.Key;
        item.Final = final;
        item.Set = map.ReadSet(final, includeSecrets: false);
    }

    private async Task DeleteAsync(ArrangeRun run, RunItem item, CancellationToken stopping)
    {
        await using var scope = scopes.CreateAsyncScope();
        await item.Arranger!.Delete(scope.ServiceProvider, item.Final!, Context(run, item, stopping));
    }

    private static ArrangeContext Context(ArrangeRun run, RunItem item, CancellationToken stopping) => new(run.Request, item.Key,
        key => item.Needs.Contains(key) && run.ByKey.GetValueOrDefault(key)?.Final is { } final ? final : throw new InvalidOperationException($"\"{item.Key}\" does not link to \"{key}\""),
        run.Secret, stopping);

    private static void Skip(ArrangeRun run, RunItem item, string why)
    {
        // When destroying, a skipped resource is simply still there.
        run.Emit("resource.state", ("id", item.Key), ("state", "failed"));
        Settle(run, item, ResourceStatus.Skipped, why);
    }

    private static void Settle(ArrangeRun run, RunItem item, ResourceStatus status, string? error)
    {
        item.Error = error;
        item.Status = status;
        run.Touch(item);
        var action = status switch { ResourceStatus.Created => "created", ResourceStatus.Deleted => "deleted", _ => "failed" };
        run.Emit("arrange.item", ("key", item.Key), ("node", item.Key), ("kind", item.Kind), ("name", item.Name ?? item.Key), ("externalId", item.ExternalId), ("action", action));
    }

    private static string Words(string kind)
    {
        var words = WordBreak().Replace(kind, "$1 $2");
        return char.ToUpperInvariant(words[0]) + words[1..];
    }

    private static Dictionary<string, List<string>> Reverse(Dictionary<string, List<string>> graph)
    {
        var reversed = graph.Keys.ToDictionary(k => k, _ => new List<string>());
        foreach (var (key, needs) in graph)
            foreach (var need in needs) reversed[need].Add(key);
        return reversed;
    }

    /// <summary>1 for what waits for nothing, else one more than the last thing it waits for.</summary>
    private static Dictionary<string, int> Waves(Dictionary<string, List<string>> waitsFor)
    {
        var wave = waitsFor.Keys.ToDictionary(k => k, _ => 1);
        var open = waitsFor.ToDictionary(w => w.Key, w => w.Value.Count);
        var users = Reverse(waitsFor);
        var free = new Queue<string>(open.Where(o => o.Value == 0).Select(o => o.Key));
        while (free.TryDequeue(out var key))
            foreach (var user in users[key])
            {
                wave[user] = Math.Max(wave[user], wave[key] + 1);
                if (--open[user] == 0) free.Enqueue(user);
            }
        return wave;
    }
}
