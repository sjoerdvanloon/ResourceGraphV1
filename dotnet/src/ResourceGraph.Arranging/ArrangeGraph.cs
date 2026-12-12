using System.Text.Json;
using System.Text.Json.Nodes;

namespace ResourceGraph.Arranging;

/// <summary>What a test needs: specs, linked by the refs that <see cref="Add{TFinal}"/> returns.</summary>
public sealed class ArrangeGraph
{
    internal sealed record Node(string Key, object Spec, ResourceMap Map);

    private readonly Dictionary<string, Node> _nodes = [];
    private readonly List<Node> _order = [];
    private readonly Dictionary<string, int> _numbers = [];

    public int Count => _order.Count;
    internal IReadOnlyList<Node> Nodes => _order;

    /// <summary>Adds a resource under a key of your own, which the live view shows ("anna").</summary>
    public Ref<TFinal> Add<TFinal>(string key, ISpecResource<TFinal> spec) where TFinal : class, IFinalResource
    {
        ArgumentNullException.ThrowIfNull(spec);
        if (!Wire.IsId(key)) throw new ArgumentException($"The key \"{key}\" must be 1 to 100 letters, digits, '.', '_', ':' or '-'.", nameof(key));
        var node = new Node(key, spec, ResourceMap.For(spec.GetType()));
        if (!_nodes.TryAdd(key, node)) throw new ArgumentException($"The key \"{key}\" is already in the graph.", nameof(key));
        _order.Add(node);
        return new Ref<TFinal>(key);
    }

    /// <summary>Adds a resource and numbers it: "user-1", "user-2".</summary>
    public Ref<TFinal> Add<TFinal>(ISpecResource<TFinal> spec) where TFinal : class, IFinalResource
    {
        ArgumentNullException.ThrowIfNull(spec);
        var kind = ResourceMap.For(spec.GetType()).Kind;
        string key;
        do key = $"{kind}-{_numbers[kind] = _numbers.GetValueOrDefault(kind) + 1}";
        while (_nodes.ContainsKey(key));
        return Add(key, spec);
    }

    /// <summary>The graph as it is sent: a flat list in which every link is also in <c>needs</c>.</summary>
    public WireGraph ToWire()
    {
        var resources = new List<WireResource>(_order.Count);
        foreach (var node in _order)
        {
            var spec = (JsonObject)JsonSerializer.SerializeToNode(node.Spec, node.Spec.GetType(), ArrangeJson.Options)!;
            var needs = Wire.LinksIn(spec);
            if (needs.FirstOrDefault(n => !_nodes.ContainsKey(n)) is { } missing)
                throw new InvalidOperationException($"\"{node.Key}\" links to \"{missing}\", which is not in this graph. Was it added to another one?");
            resources.Add(new WireResource(node.Key, node.Map.Kind, needs.Count > 0 ? needs : null, spec));
        }
        return new WireGraph(resources);
    }
}
