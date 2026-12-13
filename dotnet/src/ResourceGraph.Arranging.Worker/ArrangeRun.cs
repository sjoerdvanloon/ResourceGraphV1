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
    /// <summary>Null only in a run that was read back from the store: that one never runs again.</summary>
    public ArrangerEntry? Arranger { get; init; }
    public IReadOnlyList<string> Needs { get; init; } = [];
    /// <summary>What was asked for (arrange).</summary>
    public JsonObject? Spec { get; init; }
    /// <summary>The final object with the values the arranger set, secrets included until the result is collected.</summary>
    public object? Final { get; set; }
    /// <summary>The values the arranger set, without secrets: what is shown, saved and used to destroy it.</summary>
    public JsonObject? Set { get; set; }
    public string? Name { get; set; }
    public string? ExternalId { get; set; }
    /// <summary>The arranger was called.</summary>
    public bool Started { get; set; }
    public ResourceStatus? Status { get; set; }
    public string? Error { get; set; }

    public SavedResource Saved() => new(Key, Kind, Needs, Name, ExternalId, Set, Started, Status, Error);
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

    private readonly IRunStore? _store;
    private readonly SemaphoreSlim _saving = new(1, 1);
    private Dictionary<string, SavedResource> _unsaved = [];
    private int _savedEvents;
    private RunStatus _savedStatus = RunStatus.Queued;

    public ArrangeRun(WireRequest request, IReadOnlyList<RunItem> items, IRunStore? store = null)
    {
        (Request, Items, _store) = (request, items, store);
        ByKey = items.ToDictionary(i => i.Key);
        Id = Guid.NewGuid().ToString("N");
        CreatedAt = Now();
        Claim = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
        _claimHash = Hash(Claim);
    }

    /// <summary>A run as it was saved. Its secrets are gone, so there is nothing to claim.</summary>
    public ArrangeRun(SavedHistory saved, IRunStore store)
    {
        (Request, _store, Id, Status) = (saved.Run.Request, store, saved.Run.Id, saved.Run.Status);
        (CreatedAt, StartedAt, EndedAt, Destroys) = (saved.Run.CreatedAt, saved.Run.StartedAt, saved.Run.EndedAt, saved.Run.Destroys);
        Items = [.. saved.Resources.Select(r => new RunItem { Key = r.Key, Kind = r.Kind, Needs = r.Needs, Name = r.Name, ExternalId = r.ExternalId, Set = r.Set, Started = r.Started, Status = r.Status, Error = r.Error })];
        ByKey = Items.ToDictionary(i => i.Key);
        Restored = true;
        _events.AddRange(saved.Events);
        (_savedEvents, _savedStatus) = (_events.Count, Status);
        if (Status is RunStatus.Queued or RunStatus.Running) return;
        _ended = true;
        _finished.SetResult();
    }

    public string Id { get; }
    public WireRequest Request { get; }
    public IReadOnlyList<RunItem> Items { get; }
    public IReadOnlyDictionary<string, RunItem> ByKey { get; }
    /// <summary>Given to the caller in the answer to its request; the run itself only compares the hash.</summary>
    public string Claim { get; } = "";
    public bool Restored { get; }
    public RunStatus Status { get; private set; } = RunStatus.Queued;
    public DateTimeOffset CreatedAt { get; }
    public DateTimeOffset? StartedAt { get; private set; }
    public DateTimeOffset? EndedAt { get; private set; }
    public bool Destroying => Request.Action == ArrangeAction.Destroy;
    /// <summary>For a destroy: the run that made what it deletes, when the worker knows that run.</summary>
    public string? Destroys { get; set; }
    /// <summary>The run ended and, when there is a store, was saved.</summary>
    public Task Finished => _finished.Task;
    /// <summary>Another worker ended this run, because this one was not heard of for too long. Nothing more may be made.</summary>
    public bool Lost { get; private set; }
    /// <summary>Something happened that is not in the store yet.</summary>
    public bool Unsaved
    {
        get { lock (_lock) return _store is not null && (_unsaved.Count > 0 || _events.Count != _savedEvents || Status != _savedStatus); }
    }

    public SavedRun Saved() => new(Id, Request, Status, CreatedAt, StartedAt, EndedAt, Destroys);

    /// <param name="destroys">The runs that destroy this one.</param>
    public RunSummary Summary(IEnumerable<ArrangeRun> destroys)
    {
        var deleting = destroys.Where(d => d.Items.Any(i => i.Status == ResourceStatus.Deleted)).OrderByDescending(d => d.CreatedAt).ToList();
        var gone = deleting.SelectMany(d => d.Items).Where(i => i.Status == ResourceStatus.Deleted).Select(i => i.Key).ToHashSet();
        return new(Id, Request.RequestId, Request.Name, Request.Action, Status, Request.Environment, CreatedAt, StartedAt, EndedAt, Items.Count, Items.Count(i => i.Status is ResourceStatus.Failed or ResourceStatus.Skipped),
            Destroying ? null : Items.Count(i => i.Status == ResourceStatus.Created && !gone.Contains(i.Key)), deleting.FirstOrDefault()?.Id);
    }

    /// <summary>This run made every one of these.</summary>
    public bool Made(IReadOnlyList<RunItem> items) => !Destroying && items.All(i => i.ExternalId is not null && ByKey.GetValueOrDefault(i.Key) is { Status: ResourceStatus.Created } made && made.Kind == i.Kind && made.ExternalId == i.ExternalId);

    public void Start()
    {
        StartedAt = Now();
        Status = RunStatus.Running;
    }

    /// <summary>No more happens in this run. <see cref="Finished"/> follows with <see cref="Complete"/>.</summary>
    public void Finish()
    {
        EndedAt = Now();
        Status = Items.Any(i => i.Status is not (ResourceStatus.Created or ResourceStatus.Deleted)) ? RunStatus.Failed : Destroying ? RunStatus.Destroyed : RunStatus.Ready;
    }

    public void Complete()
    {
        lock (_lock)
        {
            _ended = true;
            Signal();
        }
        _finished.TrySetResult();
    }

    /// <summary>Puts the item's state, as it is now, in the next save.</summary>
    public void Touch(RunItem item)
    {
        if (_store is null) return;
        var saved = item.Saved();
        lock (_lock) _unsaved[item.Key] = saved;
    }

    /// <summary>
    /// Saves everything that happened up to now. Calls at the same time share one write. When it fails, what it would
    /// have saved goes along with the next one.
    /// </summary>
    public async Task SaveAsync(CancellationToken ct = default)
    {
        if (_store is null) return;
        await _saving.WaitAsync(ct);
        try
        {
            Dictionary<string, SavedResource> changed;
            string[] events;
            SavedRun run;
            lock (_lock)
            {
                if (_unsaved.Count == 0 && _events.Count == _savedEvents && Status == _savedStatus) return;
                (changed, _unsaved) = (_unsaved, []);
                events = [.. _events.Skip(_savedEvents)];
                run = Saved();
            }
            try
            {
                if (!await _store.SaveAsync(run, [.. changed.Values], _savedEvents, events, ct)) Lost = true;
                lock (_lock)
                {
                    _savedEvents += events.Length;
                    _savedStatus = run.Status;
                }
            }
            catch
            {
                lock (_lock)
                    foreach (var (key, item) in changed) _unsaved.TryAdd(key, item);
                throw;
            }
        }
        finally
        {
            _saving.Release();
        }
    }

    /// <summary>A value that must never leave the run except in the claimed result.</summary>
    public void Secret(string value)
    {
        if (value.Length >= 4) _secrets.TryAdd(value, 0);
    }

    /// <summary>Error texts come from anywhere, so a secret in one is blanked out (and what a database cannot hold).</summary>
    public string Clean(string text)
    {
        foreach (var secret in _secrets.Keys) text = text.Replace(secret, "•••", StringComparison.Ordinal);
        text = text.Replace("\0", "", StringComparison.Ordinal);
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
                var made = i.Status == ResourceStatus.Created;
                var map = made && includeSecrets && i.Final is not null ? i.Arranger?.Map : null;
                var secrets = map?.Sets.Where(s => s.Secret).Select(s => s.JsonName).ToList() ?? [];
                return new WireResultResource
                {
                    Key = i.Key, Kind = i.Kind, Status = i.Status!.Value, Needs = i.Needs.Count > 0 ? i.Needs : null, Name = i.Name, ExternalId = i.ExternalId, Error = i.Error,
                    Set = map is not null ? map.ReadSet(i.Final!, includeSecrets: true) : made ? i.Set : null,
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
            foreach (var item in Items) item.Final = null;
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

    /// <summary>
    /// The events after <paramref name="from"/>: those there are, then each new batch, until the run ends. For a run that
    /// another worker has only those there are.
    /// </summary>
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
            else if (ended || Restored) yield break;
            else await changed.WaitAsync(ct);
        }
    }

    private void Signal()
    {
        var changed = _changed;
        _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        changed.TrySetResult();
    }

    /// <summary>In whole milliseconds, so a saved run reads back exactly the same.</summary>
    private static DateTimeOffset Now() => DateTimeOffset.FromUnixTimeMilliseconds(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    private static byte[] Hash(string value) => SHA256.HashData(Encoding.UTF8.GetBytes(value));
}
