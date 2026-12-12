using System.Text.Json.Nodes;

namespace ResourceGraph.Arranging;

/// <summary>A resource was not made, or the run failed. The message says which and why.</summary>
public sealed class ArrangeException(string message) : Exception(message);

/// <summary>
/// The result of an arrange run, as complete final objects: what you sent, what the arranger set, and the links between
/// them. The same resource is the same object everywhere (<c>user.UserGroups[0]</c> is <c>Get(support)</c>). Final
/// objects can point at each other, so do not serialise one whole.
/// </summary>
public sealed class Arranged
{
    private readonly Dictionary<string, WireResultResource> _results;
    private readonly Dictionary<string, object> _finals = [];

    public WireResult Result { get; }
    public string RunId => Result.RunId;
    public bool Ready => Result.Status == RunStatus.Ready;

    /// <summary>What went wrong, one sentence per resource.</summary>
    public IReadOnlyList<string> Errors => [.. Result.Resources.Where(r => r.Error is not null).Select(r => $"{r.Key}: {r.Error}")];

    public Arranged(ArrangeGraph graph, WireResult result)
    {
        Result = result;
        _results = result.Resources.ToDictionary(r => r.Key);
        var made = graph.Nodes.Where(n => _results.GetValueOrDefault(n.Key)?.Status == ResourceStatus.Created).ToList();
        foreach (var node in made)
        {
            var final = node.Map.FromSet(_results[node.Key].Set);
            foreach (var copy in node.Map.Copies) copy.To.SetValue(final, copy.From.GetValue(node.Spec));
            _finals[node.Key] = final;
        }
        // Every object exists now, so links can point at them.
        var incoming = new Dictionary<(string Target, Type Spec, string Property), List<object>>();
        foreach (var node in made)
            foreach (var link in node.Map.Links)
            {
                var refs = link.From.GetValue(node.Spec) switch
                {
                    null => [],
                    ResourceRef one => [one],
                    var many => ((System.Collections.IEnumerable)many).Cast<ResourceRef>().Distinct().ToList(),
                };
                var targets = refs.Select(r => _finals[r.Key]).ToList();
                link.To.SetValue(_finals[node.Key], link.Many ? ArrayOf(link.Target, targets) : targets.FirstOrDefault());
                foreach (var r in refs)
                {
                    var at = (r.Key, node.Map.SpecType, link.From.Name);
                    (incoming.TryGetValue(at, out var list) ? list : incoming[at] = []).Add(_finals[node.Key]);
                }
            }
        foreach (var node in made)
            foreach (var back in node.Map.BackLinks)
                back.To.SetValue(_finals[node.Key], ArrayOf(back.Source, incoming.GetValueOrDefault((node.Key, back.FromSpec, back.FromProperty)) ?? []));
    }

    /// <summary>The final object; throws with the reason when it was not made.</summary>
    public TFinal Get<TFinal>(Ref<TFinal> resource) where TFinal : class, IFinalResource =>
        _finals.TryGetValue(resource.Key, out var final) ? (TFinal)final
        : throw new ArrangeException(_results.TryGetValue(resource.Key, out var r) ? $"\"{resource.Key}\" was not made: {r.Error ?? r.Status.ToString()}" : $"\"{resource.Key}\" is not in this run.");

    /// <summary>Throws when anything was not made. What was made is still there: destroy it.</summary>
    public Arranged EnsureReady() => Ready ? this : throw new ArrangeException($"Arranging failed. {string.Join(" ", Errors)}");

    /// <summary>What to send to destroy this run. It holds no secrets.</summary>
    public WireTarget ToDestroyTarget() => new(Resources:
    [
        .. Result.Resources.Where(r => r.Status == ResourceStatus.Created).Select(r => new WireTargetResource(r.Key, r.Kind, r.Needs, Public(r), r.Name, r.ExternalId)),
    ]);

    private static JsonObject Public(WireResultResource r)
    {
        var set = r.Set?.DeepClone().AsObject() ?? [];
        foreach (var name in r.Secrets ?? []) set.Remove(name);
        return set;
    }

    private static Array ArrayOf(Type type, List<object> items)
    {
        var array = Array.CreateInstance(type, items.Count);
        for (var i = 0; i < items.Count; i++) array.SetValue(items[i], i);
        return array;
    }
}
