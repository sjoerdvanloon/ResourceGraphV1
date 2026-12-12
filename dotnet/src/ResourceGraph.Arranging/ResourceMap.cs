using System.Collections;
using System.Collections.Concurrent;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ResourceGraph.Arranging;

/// <summary>A spec or final class that cannot work as written. The message says which property and why.</summary>
public sealed class ResourceMapException(string message) : Exception(message);

/// <summary>
/// How a spec class and its final class fit together: what the arranger sets, what is copied from the spec, and what is
/// a link. Built once per spec class and checked completely, so a final property nobody fills is found on first use.
/// </summary>
public sealed class ResourceMap
{
    private static readonly ConcurrentDictionary<Type, ResourceMap> Maps = new();

    public sealed record SetProperty(PropertyInfo Property, string JsonName, bool Secret);
    internal sealed record Copy(PropertyInfo From, PropertyInfo To);
    internal sealed record Link(PropertyInfo From, PropertyInfo To, Type Target, bool Many);
    internal sealed record BackLink(PropertyInfo To, Type Source, Type FromSpec, string FromProperty);

    public string Kind { get; }
    public Type SpecType { get; }
    public Type FinalType { get; }
    public IReadOnlyList<SetProperty> Sets { get; }
    public SetProperty Id { get; }
    internal IReadOnlyList<Copy> Copies { get; }
    internal IReadOnlyList<Link> Links { get; }
    internal IReadOnlyList<BackLink> BackLinks { get; }
    private readonly SetProperty? _setName;

    public static ResourceMap For(Type specType) => Maps.GetOrAdd(specType, type => new ResourceMap(type));

    private ResourceMap(Type spec)
    {
        SpecType = spec;
        FinalType = FinalTypeOf(spec) ?? throw new ResourceMapException($"{spec.Name} must implement ISpecResource<its final class> exactly once.");
        Kind = spec.GetCustomAttribute<ArrangeKindAttribute>()?.Kind ?? throw new ResourceMapException($"{spec.Name} needs [ArrangeKind(\"…\")].");
        if (!Wire.IsId(Kind)) throw new ResourceMapException($"The kind \"{Kind}\" of {spec.Name} must be letters, digits, '.', '_', ':' or '-'.");
        foreach (var type in new[] { spec, FinalType })
            if (type.GetFields(BindingFlags.Public | BindingFlags.Instance).FirstOrDefault() is { } field)
                throw new ResourceMapException($"{type.Name}.{field.Name} is a field, which is not sent. Make it a property: {field.Name} {{ get; set; }}.");
        if (FinalType.IsAbstract || FinalType.GetConstructor(Type.EmptyTypes) is null) throw new ResourceMapException($"{FinalType.Name} needs a public constructor without parameters.");

        var specProperties = Properties(spec).ToDictionary(p => p.Name);
        var sets = new List<SetProperty>();
        var copies = new List<Copy>();
        var links = new List<Link>();
        var backLinks = new List<BackLink>();
        foreach (var to in Properties(FinalType).Where(p => p.SetMethod is { IsPublic: true }))
        {
            if (to.GetCustomAttribute<ArrangeSetsAttribute>() is { } mark)
                sets.Add(new SetProperty(to, JsonName(to), mark.Secret));
            else if (to.GetCustomAttribute<ArrangeLinkedFromAttribute>() is { } from)
                backLinks.Add(CheckBackLink(to, from));
            else if (!specProperties.TryGetValue(to.Name, out var own))
                throw new ResourceMapException($"Nobody fills {FinalType.Name}.{to.Name}: mark it [ArrangeSets] or add {to.Name} to {spec.Name}.");
            else if (LinkTarget(own.PropertyType) is { } target)
            {
                var one = target.Final;
                if (target.Many ? !to.PropertyType.IsAssignableFrom(one.MakeArrayType()) : to.PropertyType != one)
                    throw new ResourceMapException($"{FinalType.Name}.{to.Name} must be {one.Name}{(target.Many ? "[]" : "")}, because {spec.Name}.{own.Name} links to {one.Name}.");
                links.Add(new Link(own, to, one, target.Many));
            }
            else if (!to.PropertyType.IsAssignableFrom(own.PropertyType))
                throw new ResourceMapException($"{FinalType.Name}.{to.Name} and {spec.Name}.{own.Name} have different types, so it cannot be copied.");
            else copies.Add(new Copy(own, to));
        }
        (Sets, Copies, Links, BackLinks) = (sets, copies, links, backLinks);
        var ids = sets.Where(s => s.Property.GetCustomAttribute<ArrangeSetsAttribute>()!.Id).ToList();
        Id = ids.Count == 1 ? ids[0] : throw new ResourceMapException($"{FinalType.Name} needs exactly one [ArrangeSets(Id = true)] property; it has {ids.Count}.");
        if (Id.Secret) throw new ResourceMapException($"{FinalType.Name}.{Id.Property.Name} is the id, so it cannot be secret.");
        _setName = sets.FirstOrDefault(s => s.Property.Name == "Name" && s.Property.PropertyType == typeof(string) && !s.Secret);    }

    /// <summary>What the resource is called: the name the arranger gave it, else the one the spec asked for, else null.</summary>
    public string? NameOf(JsonObject? spec, object? final) =>
        (final is null ? null : _setName?.Property.GetValue(final) as string) is { Length: > 0 } set ? set
        : spec?["name"] is JsonValue value && value.TryGetValue(out string? asked) && asked.Length > 0 ? asked : null;

    /// <summary>The values the arranger set, as they go over the wire.</summary>
    public JsonObject ReadSet(object final, bool includeSecrets)
    {
        var set = new JsonObject();
        foreach (var p in Sets)
            if (includeSecrets || !p.Secret) set[p.JsonName] = JsonSerializer.SerializeToNode(p.Property.GetValue(final), p.Property.PropertyType, ArrangeJson.Options);
        return set;
    }

    /// <summary>A final object with only the arranger's values filled in.</summary>
    public object FromSet(JsonObject? set)
    {
        var final = Activator.CreateInstance(FinalType)!;
        if (set is null) return final;
        foreach (var p in Sets)
            if (set.TryGetPropertyValue(p.JsonName, out var value) && value is not null)
                p.Property.SetValue(final, value.Deserialize(p.Property.PropertyType, ArrangeJson.Options));
        return final;
    }

    /// <summary>The [ArrangeSets] properties that were left empty: null, "" or an empty Guid. (0 and false may be meant.)</summary>
    public IReadOnlyList<string> Missing(object final) =>
        [.. Sets.Where(s => IsEmpty(s.Property.GetValue(final))).Select(s => s.Property.Name)];

    private static bool IsEmpty(object? value) => value is null or "" || value is Guid id && id == Guid.Empty;

    private static IEnumerable<PropertyInfo> Properties(Type type) => type.GetProperties(BindingFlags.Public | BindingFlags.Instance).Where(p => p.CanRead && p.GetIndexParameters().Length == 0);

    private static string JsonName(PropertyInfo p) => JsonNamingPolicy.CamelCase.ConvertName(p.Name);

    private static Type? FinalTypeOf(Type spec)
    {
        var found = spec.GetInterfaces().Where(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(ISpecResource<>)).ToList();
        return found.Count == 1 ? found[0].GetGenericArguments()[0] : null;
    }

    private static (Type Final, bool Many)? LinkTarget(Type type)
    {
        if (RefArgument(type) is { } one) return (one, false);
        if (type == typeof(string) || !typeof(IEnumerable).IsAssignableFrom(type)) return null;
        var item = type.IsArray ? type.GetElementType() : type.GetInterfaces().Append(type).FirstOrDefault(i => i.IsGenericType && i.GetGenericTypeDefinition() == typeof(IEnumerable<>))?.GetGenericArguments()[0];
        return item is not null && RefArgument(item) is { } many ? (many, true) : null;
    }

    private static Type? RefArgument(Type type) => type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Ref<>) ? type.GetGenericArguments()[0] : null;

    private BackLink CheckBackLink(PropertyInfo to, ArrangeLinkedFromAttribute from)
    {
        var source = FinalTypeOf(from.Spec) ?? throw new ResourceMapException($"{FinalType.Name}.{to.Name}: {from.Spec.Name} is not a spec class.");
        if (from.Spec.GetProperty(from.Property) is not { } property || LinkTarget(property.PropertyType)?.Final != FinalType)
            throw new ResourceMapException($"{FinalType.Name}.{to.Name}: {from.Spec.Name}.{from.Property} does not link to {FinalType.Name}.");
        if (!to.PropertyType.IsAssignableFrom(source.MakeArrayType())) throw new ResourceMapException($"{FinalType.Name}.{to.Name} must be {source.Name}[].");
        return new BackLink(to, source, from.Spec, from.Property);
    }
}
