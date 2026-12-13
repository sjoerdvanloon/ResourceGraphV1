using System.Text.Json.Nodes;

namespace ResourceGraph.Arranging.Worker;

/// <summary>
/// Keeps runs when the worker stops. Nothing that goes in holds a secret: <see cref="SavedResource.Set"/> leaves them
/// out, and error texts are cleaned first.
/// </summary>
public interface IRunStore
{
    /// <summary>
    /// Gets ready; throws when it cannot. Several workers may use one store for a while (a new version starts before the
    /// old one stops), so each run belongs to the worker that has it in memory: <paramref name="lease"/> is how long it
    /// stays that worker's after the last <see cref="AddAsync"/> or <see cref="RenewAsync"/>.
    /// </summary>
    Task OpenAsync(TimeSpan lease, CancellationToken ct);

    /// <summary>Answers when the store can be used, throws when it cannot.</summary>
    Task PingAsync(CancellationToken ct);

    /// <summary>Saves a run that was just received. False when its request id was used before.</summary>
    Task<bool> AddAsync(SavedRun run, IReadOnlyList<SavedResource> resources, CancellationToken ct);

    /// <summary>
    /// Saves what changed, all of it or nothing. <paramref name="events"/> follow the first <paramref name="saved"/>.
    /// May be called again with the same values when it is unclear whether an earlier call arrived.
    /// False when the run was already ended, by another worker: then only the resources are saved, so it stays on record
    /// what was made.
    /// </summary>
    Task<bool> SaveAsync(SavedRun run, IReadOnlyList<SavedResource> changed, int saved, IReadOnlyList<string> events, CancellationToken ct);

    Task<SavedHistory?> FindAsync(string id, CancellationToken ct);

    /// <summary>The newest arrange run in this environment that made every one of these resources (by key, kind and external id), or null.</summary>
    Task<string?> MadeByAsync(string environment, IReadOnlyList<SavedResource> resources, CancellationToken ct);

    /// <summary>The newest runs first.</summary>
    Task<IReadOnlyList<RunSummary>> ListAsync(int limit, CancellationToken ct);

    /// <summary>Says that this worker still has these runs.</summary>
    Task RenewAsync(IReadOnlyCollection<string> runs, CancellationToken ct);

    /// <summary>Takes over the unfinished runs whose worker is gone, except <paramref name="mine"/>.</summary>
    Task<TakenOver> TakeOverAsync(IReadOnlyCollection<string> mine, CancellationToken ct);

    /// <summary>Forgets runs that are too old, but never one whose resources are still there. Returns how many.</summary>
    Task<int> CleanAsync(CancellationToken ct);
}

/// <param name="Abandoned">Runs that are now this worker's to end.</param>
/// <param name="Others">There are more unfinished runs, and their worker was there a moment ago.</param>
public sealed record TakenOver(IReadOnlyList<string> Abandoned, bool Others);

/// <param name="Destroys">For a destroy: the arrange run whose resources it deletes, when the worker knows that run.</param>
public sealed record SavedRun(string Id, WireRequest Request, RunStatus Status, DateTimeOffset CreatedAt, DateTimeOffset? StartedAt, DateTimeOffset? EndedAt, string? Destroys = null);

/// <param name="Started">The arranger was called. Without a status that means: it may or may not have done it.</param>
/// <param name="Set">The values the arranger set, without secrets.</param>
public sealed record SavedResource(string Key, string Kind, IReadOnlyList<string> Needs, string? Name, string? ExternalId, JsonObject? Set, bool Started, ResourceStatus? Status, string? Error);

public sealed record SavedHistory(SavedRun Run, IReadOnlyList<SavedResource> Resources, IReadOnlyList<string> Events);

/// <summary>One line in the list of runs. <c>Status</c> is how the run itself ended; a later destroy does not change it.</summary>
/// <param name="StillThere">For an arrange run: what it made and no later run deleted.</param>
/// <param name="DestroyedBy">The newest run that deleted something this run made.</param>
public sealed record RunSummary(string RunId, string RequestId, string? Name, ArrangeAction Action, RunStatus Status, string Environment, DateTimeOffset CreatedAt, DateTimeOffset? StartedAt, DateTimeOffset? EndedAt, int Resources, int Failed, int? StillThere = null, string? DestroyedBy = null);
