using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;

namespace ResourceGraph.Arranging.Worker;

/// <summary>Makes and deletes one kind of resource with your own API calls. One class per kind.</summary>
public interface IArranger<in TSpec, TFinal> where TSpec : class, ISpecResource<TFinal> where TFinal : class, IFinalResource
{
    /// <summary>Makes it and returns a final object with only the [ArrangeSets] properties filled in.</summary>
    Task<TFinal> CreateAsync(TSpec spec, ArrangeContext context);

    /// <summary>
    /// Deletes it. <paramref name="final"/> holds the [ArrangeSets] values, without secrets. Already gone counts as
    /// deleted, because a destroy may be sent twice.
    /// </summary>
    Task DeleteAsync(TFinal final, ArrangeContext context);
}

/// <summary>The call failed, and nothing was made, so it is safe to try again. Any other exception is not retried.</summary>
public sealed class ArrangeRetryException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>What an arranger knows about the run it works in.</summary>
public sealed class ArrangeContext
{
    private const string Letters = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private readonly Func<string, object> _find;
    private readonly Action<string> _secret;

    internal ArrangeContext(WireRequest request, string key, Func<string, object> find, Action<string> secret, CancellationToken cancellation)
    {
        (Key, RequestId, Scope, Environment, Cancellation) = (key, request.RequestId, request.Scope, request.Environment, cancellation);
        (_find, _secret) = (find, secret);
        // Six characters from the request id: the same request gives the same names, another run never does.
        Tag = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(request.RequestId)))[..6];
    }

    /// <summary>The resource's key in the graph ("anna").</summary>
    public string Key { get; }
    public string RequestId { get; }
    public ArrangeScope Scope { get; }
    public string Environment { get; }
    public string Tag { get; }
    public CancellationToken Cancellation { get; }

    /// <summary>"anna-3f09c1": unique in the test environment, and readable.</summary>
    public string UniqueName(string? name = null) => $"{name ?? Key}-{Tag}";

    /// <summary>A password with a lower case letter, an upper case letter, a digit and a symbol. Kept out of every event.</summary>
    public string NewPassword(int length = 20)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(length, 12);
        var password = RandomNumberGenerator.GetString(Letters, length - 4) + "aZ7!";
        _secret(password);
        return password;
    }

    /// <summary>A resource this one links to. It is already made; only its [ArrangeSets] values are filled in.</summary>
    public TFinal Get<TFinal>(Ref<TFinal> resource) where TFinal : class, IFinalResource => (TFinal)_find(resource.Key);
}

/// <summary>An arranger without its types, so the runner can call any of them.</summary>
internal sealed record ArrangerEntry(ResourceMap Map, Func<IServiceProvider, JsonObject, ArrangeContext, Task<object>> Create, Func<IServiceProvider, object, ArrangeContext, Task> Delete);

/// <summary>The arrangers of this worker, by kind.</summary>
public sealed class ArrangerRegistry
{
    private readonly Dictionary<string, ArrangerEntry> _byKind = [];

    public IReadOnlyCollection<string> Kinds => _byKind.Keys;

    internal ArrangerEntry? Find(string kind) => _byKind.GetValueOrDefault(kind);

    internal void Add<TSpec, TFinal, TArranger>() where TSpec : class, ISpecResource<TFinal> where TFinal : class, IFinalResource where TArranger : class, IArranger<TSpec, TFinal>
    {
        var map = ResourceMap.For(typeof(TSpec));
        var entry = new ArrangerEntry(map,
            async (services, json, context) =>
            {
                var spec = json.Deserialize<TSpec>(ArrangeJson.Options)!;
                return await services.GetRequiredService<TArranger>().CreateAsync(spec, context) ?? throw new InvalidOperationException($"{typeof(TArranger).Name} returned nothing.");
            },
            (services, final, context) => services.GetRequiredService<TArranger>().DeleteAsync((TFinal)final, context));
        if (!_byKind.TryAdd(map.Kind, entry)) throw new InvalidOperationException($"There are two arrangers for the kind \"{map.Kind}\".");
    }
}
