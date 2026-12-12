using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace ResourceGraph.Arranging.Worker;

/// <summary>One resource in a run, and how it is going.</summary>
internal sealed class RunItem
{
    public required string Key { get; init; }
    public required string Kind { get; init; }
    public required ArrangerEntry Arranger { get; init; }
    public IReadOnlyList<string> Needs { get; init; } = [];
    /// <summary>What was asked for (arrange).</summary>
    public JsonObject? Spec { get; init; }
    /// <summary>The final object with the values the arranger set: the result of an arrange, the input of a destroy.</summary>
    public object? Final { get; set; }
    public string? Name { get; set; }
    public string? ExternalId { get; set; }
    public ResourceStatus? Status { get; set; }
    public string? Error { get; set; }
}

/// <summary>A run in the worker's memory: its items, its events for the live view, and its result.</summary>
internal sealed class ArrangeRun
{
    private static readonly double ClockStart = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    private readonly Lock _lock = new();
    private readonly List<string> _events = [];
    private readonly ConcurrentDictionary<string, byte> _secrets = [];
    private readonly TaskCompletionSource _finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private TaskCompletionSource _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private byte[]? _claimHash;
    private bool _ended;

    public ArrangeRun(WireRequest request, IReadOnlyList<RunItem> items)
    {
        (Request, Items) = (request, items);
        ByKey = items.ToDictionary(i => i.Key);
        Claim = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        _claimHash = Hash(Claim);
    }

    public string Id { get; } = Guid.NewGuid().ToString("N");
    public WireRequest Request { get; }
    public IReadOnlyList<RunItem> Items { get; }
    public IReadOnlyDictionary<string, RunItem> ByKey { get; }
    /// <summary>Given to the caller in the answer to its request; the run itself only compares the hash.</summary>
    public string Claim { get; }
    public RunStatus Status { get; private set; } = RunStatus.Queued;
    public DateTimeOffset? StartedAt { get; private set; }
    public DateTimeOffset? EndedAt { get; private set; }
    public bool Destroying => Request.Action == ArrangeAction.Destroy;
    public Task Finished => _finished.Task;

    public void Start()
    {
        StartedAt = DateTimeOffset.UtcNow;
        Status = RunStatus.Running;
    }

    public void Finish()
    {
        Status = Items.Any(i => i.Status is not (ResourceStatus.Created or ResourceStatus.Deleted)) ? RunStatus.Failed : Destroying ? RunStatus.Destroyed : RunStatus.Ready;
        EndedAt = DateTimeOffset.UtcNow;
        lock (_lock)
        {
            _ended = true;
            Signal();
        }
        _finished.TrySetResult();
    }

    /// <summary>A value that must never leave the run except in the claimed result.</summary>
    public void Secret(string value)
    {
        if (value.Length >= 4) _secrets.TryAdd(value, 0);
    }

    /// <summary>Error texts come from anywhere, so a secret in one is blanked out.</summary>
    public string Clean(string text)
    {
        foreach (var secret in _secrets.Keys) text = text.Replace(secret, "•••", StringComparison.Ordinal);
        return text.Length > 500 ? text[..500] : text;
    }

    /// <summary>The result. Secrets only go in for the claim.</summary>
    public WireResult Result(bool includeSecrets = false) => new()
    {
        Action = Request.Action,
        RequestId = Request.RequestId,
        RunId = Id,
        Name = Request.Name,
        Status = Status,
        StartedAt = StartedAt,
        EndedAt = EndedAt,
        Resources =
        [
            // While it runs, only what is settled.
            .. Items.Where(i => i.Status is not null).Select(i =>
            {
                var made = i.Status == ResourceStatus.Created && i.Final is not null;
                var secrets = made && includeSecrets ? i.Arranger.Map.Sets.Where(s => s.Secret).Select(s => s.JsonName).ToList() : [];
                return new WireResultResource
                {
                    Key = i.Key, Kind = i.Kind, Status = i.Status!.Value, Needs = i.Needs.Count > 0 ? i.Needs : null, Name = i.Name, ExternalId = i.ExternalId, Error = i.Error,
                    Set = made ? i.Arranger.Map.ReadSet(i.Final!, includeSecrets) : null,
                    Secrets = secrets.Count > 0 ? secrets : null,
                };
            }),
        ],
    };

    /// <summary>The result with its secrets, once: the worker forgets them here. Null when the claim is wrong or used.</summary>
    public WireResult? TakeResult(string? claim)
    {
        lock (_lock)
        {
            if (_claimHash is null || claim is null || !CryptographicOperations.FixedTimeEquals(_claimHash, Hash(claim))) return null;
            _claimHash = null;
            var result = Result(includeSecrets: true);
            foreach (var item in Items.Where(i => i.Final is not null)) item.Final = item.Arranger.Map.FromSet(item.Arranger.Map.ReadSet(item.Final!, includeSecrets: false));
            return result;
        }
    }

    /// <summary>Writes one event in Resource Graph's event format, version 2.</summary>
    public void Emit(string name, params ReadOnlySpan<(string Key, JsonNode? Value)> fields)
    {
        var line = new JsonObject { ["v"] = 2, ["event"] = name };
        foreach (var (key, value) in fields)
            if (value is not null) line[key] = value;
        lock (_lock)
        {
            // Inside the lock, so the order and the times agree.
            line["ts"] = Math.Round(ClockStart + Clock.Elapsed.TotalMilliseconds, 3);
            _events.Add(line.ToJsonString());
            Signal();
        }
    }

    /// <summary>The events after <paramref name="from"/>: those there are, then each new batch, until the run ends.</summary>
    public async IAsyncEnumerable<(int Last, string[] Lines)> ReadEvents(int from, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        var at = from;
        while (true)
        {
            string[] lines;
            bool ended;
            Task changed;
            lock (_lock)
            {
                if (at < 0 || at > _events.Count) at = 0;
                lines = [.. _events.Skip(at).Take(500)];
                ended = _ended;
                changed = _changed.Task;
            }
            if (lines.Length > 0)
            {
                at += lines.Length;
                yield return (at, lines);
            }
            else if (ended) yield break;
            else await changed.WaitAsync(ct);
        }
    }

    private void Signal()
    {
        var changed = _changed;
        _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        changed.TrySetResult();
    }

    private static byte[] Hash(string value) => SHA256.HashData(Encoding.UTF8.GetBytes(value));
}
