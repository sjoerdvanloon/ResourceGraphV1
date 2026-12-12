using System.Text.Json;
using System.Text.Json.Serialization;

namespace ResourceGraph.Arranging;

/// <summary>A resource as it really exists, after arranging: what a test works with.</summary>
public interface IFinalResource;

/// <summary>What the caller wants. It names its final type, so results come back typed.</summary>
public interface ISpecResource<TFinal> where TFinal : class, IFinalResource;

/// <summary>The kind's name on the wire. Fixed here, so renaming the class does not break a running worker.</summary>
[AttributeUsage(AttributeTargets.Class, Inherited = false)]
public sealed class ArrangeKindAttribute(string kind) : Attribute
{
    public string Kind { get; } = kind;
}

/// <summary>The arranger fills this property; every other property is copied from the spec or is a link.</summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ArrangeSetsAttribute : Attribute
{
    /// <summary>The id the real system knows it by. Every final class has exactly one.</summary>
    public bool Id { get; init; }

    /// <summary>Handed to the caller once; never in an event, a saved run or the live view.</summary>
    public bool Secret { get; init; }
}

/// <summary>
/// The other side of a link: filled with every resource whose spec links here. <c>[ArrangeLinkedFrom(typeof(UserSpec),
/// nameof(UserSpec.UserGroups))] FinalUser[] Members</c>. Only the spec side is ever sent, so links cannot form a cycle.
/// </summary>
[AttributeUsage(AttributeTargets.Property)]
public sealed class ArrangeLinkedFromAttribute(Type spec, string property) : Attribute
{
    public Type Spec { get; } = spec;
    public string Property { get; } = property;
}

/// <summary>A link to a resource in the graph, by key. Comes from <see cref="ArrangeGraph.Add{TFinal}"/>.</summary>
public abstract record ResourceRef(string Key);

/// <inheritdoc />
public sealed record Ref<TFinal>(string Key) : ResourceRef(Key) where TFinal : class, IFinalResource;

/// <summary>The JSON both sides use: camelCase, enums as text, no nulls, links as <c>{ "$ref": "key" }</c>.</summary>
public static class ArrangeJson
{
    public const string RefName = "$ref";

    public static JsonSerializerOptions Options { get; } = Create();

    private static JsonSerializerOptions Create()
    {
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web) { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull };
        options.Converters.Add(new JsonStringEnumConverter(JsonNamingPolicy.CamelCase));
        options.Converters.Add(new RefConverterFactory());
        options.MakeReadOnly(populateMissingResolver: true);
        return options;
    }

    private sealed class RefConverterFactory : JsonConverterFactory
    {
        public override bool CanConvert(Type type) => type.IsGenericType && type.GetGenericTypeDefinition() == typeof(Ref<>);

        public override JsonConverter CreateConverter(Type type, JsonSerializerOptions options) =>
            (JsonConverter)Activator.CreateInstance(typeof(RefConverter<>).MakeGenericType(type.GetGenericArguments()))!;
    }

    private sealed class RefConverter<TFinal> : JsonConverter<Ref<TFinal>> where TFinal : class, IFinalResource
    {
        public override Ref<TFinal> Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
        {
            using var link = JsonDocument.ParseValue(ref reader);
            return link.RootElement.ValueKind == JsonValueKind.Object && link.RootElement.TryGetProperty(RefName, out var key) && key.GetString() is { Length: > 0 } value
                ? new Ref<TFinal>(value)
                : throw new JsonException($"A link must be {{ \"{RefName}\": \"<key>\" }}.");
        }

        public override void Write(Utf8JsonWriter writer, Ref<TFinal> value, JsonSerializerOptions options)
        {
            writer.WriteStartObject();
            writer.WriteString(RefName, value.Key);
            writer.WriteEndObject();
        }
    }
}
