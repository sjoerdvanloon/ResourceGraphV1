using System.Collections.Concurrent;

namespace CaseManagement.Worker;

/// <summary>The system under test. Replace <see cref="FakeCaseApi"/> with calls to the real one.</summary>
public interface ICaseApi
{
    Task<Guid> CreateGroup(string name);
    Task<Guid> CreateUser(string name, string password, bool active, IReadOnlyCollection<Guid> groups);
    Task<Guid> CreateCaseType(string name, IReadOnlyCollection<Guid> handledBy);
    Task<string> CreateCase(string subject, Guid caseType, Guid reporter, Guid? handler);
    Task Delete(string id);
}

/// <summary>The API was too busy to do anything.</summary>
public sealed class CaseApiBusyException() : Exception("HTTP 503: the case API is busy");

public sealed class FakeCaseApiOptions
{
    /// <summary>The longest a call takes; 0 for tests.</summary>
    public int MaxLatencyMs { get; set; } = 900;
    /// <summary>The chance that a call is refused because the API is busy.</summary>
    public double BusyRate { get; set; } = 0.06;
}

/// <summary>An API in memory that is as strict as a real one: unique names, existing ids, and no delete of something in use.</summary>
public sealed class FakeCaseApi(FakeCaseApiOptions options) : ICaseApi
{
    private sealed record Row(string Name, string[] Uses);

    private readonly ConcurrentDictionary<string, Row> _rows = [];
    private readonly Lock _lock = new();
    private int _cases;

    /// <summary>The ids that exist now.</summary>
    public IReadOnlyCollection<string> Ids => [.. _rows.Keys];

    public Task<Guid> CreateGroup(string name) => Create(name, []);

    public Task<Guid> CreateUser(string name, string password, bool active, IReadOnlyCollection<Guid> groups)
    {
        if (password.Length < 12) throw new ArgumentException("HTTP 400: the password is too short");
        return Create(name, groups);
    }

    public Task<Guid> CreateCaseType(string name, IReadOnlyCollection<Guid> handledBy) => Create(name, handledBy);

    public async Task<string> CreateCase(string subject, Guid caseType, Guid reporter, Guid? handler)
    {
        var id = $"C-{Interlocked.Increment(ref _cases):0000}";
        Guid[] uses = handler is { } h ? [caseType, reporter, h] : [caseType, reporter];
        await Add(id, new Row(id, [.. uses.Select(u => u.ToString())]));
        return id;
    }

    public async Task Delete(string id)
    {
        await Latency();
        lock (_lock)
        {
            if (_rows.Values.FirstOrDefault(r => r.Uses.Contains(id)) is { } user) throw new InvalidOperationException($"HTTP 409: \"{user.Name}\" still uses it");
            _rows.TryRemove(id, out _);
        }
    }

    private async Task<Guid> Create(string name, IReadOnlyCollection<Guid> uses)
    {
        var id = Guid.NewGuid();
        await Add(id.ToString(), new Row(name, [.. uses.Select(u => u.ToString())]));
        return id;
    }

    private async Task Add(string id, Row row)
    {
        await Latency();
        lock (_lock)
        {
            if (_rows.Values.Any(r => r.Name == row.Name)) throw new InvalidOperationException($"HTTP 409: the name \"{row.Name}\" is taken");
            if (row.Uses.FirstOrDefault(u => !_rows.ContainsKey(u)) is { } missing) throw new InvalidOperationException($"HTTP 404: {missing} does not exist");
            _rows[id] = row;
        }
    }

    private async Task Latency()
    {
        if (options.MaxLatencyMs > 0) await Task.Delay(Random.Shared.Next(options.MaxLatencyMs / 4, options.MaxLatencyMs));
        if (Random.Shared.NextDouble() < options.BusyRate) throw new CaseApiBusyException();
    }
}
