using System.Text.Json;
using System.Text.Json.Nodes;
using CaseManagement.Contracts;

namespace ResourceGraph.Arranging.Tests;

public class GraphTests
{
    [Fact]
    public void The_client_sends_the_JSON_the_site_reads()
    {
        var graph = new ArrangeGraph();
        var support = graph.Add("support", new UserGroupSpec { Name = "Support" });
        graph.Add("anna", new UserSpec { UserGroups = { support }, OutOfOffice = new(new(2026, 12, 24), new(2027, 1, 2), "Back in January") });
        graph.Add("bram", new UserSpec { Name = "bram", Active = false, UserGroups = { support } });
        var request = new WireRequest
        {
            Action = ArrangeAction.Arrange, RequestId = "req-typed-1", Name = "Leave request", Environment = "test-03",
            Scope = new("482", Test: "opens a leave request"), Options = new(4, 1), Graph = graph.ToWire(),
        };
        var fixture = JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "typed-request.v3.json")));
        var sent = JsonSerializer.SerializeToNode(request, ArrangeJson.Options);
        Assert.True(JsonNode.DeepEquals(fixture, sent), sent!.ToJsonString());
        Assert.Empty(Wire.Check(request));
        Assert.Empty(Wire.Check(fixture.Deserialize<WireRequest>(ArrangeJson.Options)!));
    }

    [Fact]
    public void Mistakes_in_a_request_come_back_as_sentences()
    {
        static WireRequest With(params WireResource[] resources) => new() { Action = ArrangeAction.Arrange, RequestId = "r", Environment = "e", Scope = new("1"), Graph = new(resources) };
        static WireResource R(string key, string[]? needs = null, JsonObject? spec = null) => new(key, "user", needs, spec ?? []);
        Assert.Contains("used twice", Assert.Single(Wire.Check(With(R("a"), R("a")))));
        Assert.Contains("not in the graph", Assert.Single(Wire.Check(With(R("a", ["b"])))));
        Assert.Contains("not in its \"needs\"", Assert.Single(Wire.Check(With(R("b"), R("a", null, new() { ["x"] = new JsonObject { ["$ref"] = "b" } })))));
        Assert.Contains("none can go first", Assert.Single(Wire.Check(With(R("a", ["b"]), R("b", ["a"])))));
        Assert.Contains("looks like a secret", Assert.Single(Wire.Check(With(R("a", null, new() { ["password"] = "x" })))));
        Assert.Contains("at least one", Assert.Single(Wire.Check(With())));
    }

    [Fact]
    public void A_ref_from_another_graph_is_refused_before_anything_is_sent()
    {
        var other = new ArrangeGraph().Add("support", new UserGroupSpec());
        var graph = new ArrangeGraph();
        graph.Add("anna", new UserSpec { UserGroups = { other } });
        Assert.Contains("another one", Assert.Throws<InvalidOperationException>(graph.ToWire).Message);
        Assert.Throws<ArgumentException>(() => graph.Add("anna", new UserSpec()));
        Assert.Equal("user-1", graph.Add(new UserSpec()).Key);
    }

    // Final classes that cannot work, each with one mistake.
    [ArrangeKind("a")] private sealed class NobodyFills : ISpecResource<NobodyFills.F> { public sealed class F : IFinalResource { [ArrangeSets(Id = true)] public string Id { get; set; } = ""; public int Age { get; set; } } }
    [ArrangeKind("b")] private sealed class NoId : ISpecResource<NoId.F> { public sealed class F : IFinalResource { [ArrangeSets] public string Name { get; set; } = ""; } }
    [ArrangeKind("c")] private sealed class OtherType : ISpecResource<OtherType.F> { public int Age { get; init; } public sealed class F : IFinalResource { [ArrangeSets(Id = true)] public string Id { get; set; } = ""; public string Age { get; set; } = ""; } }
    [ArrangeKind("d")] private sealed class HasField : ISpecResource<HasField.F> { public sealed class F : IFinalResource { [ArrangeSets(Id = true)] public string Id { get; set; } = ""; public bool active = true; } }
    private sealed class NoKind : ISpecResource<FinalUserGroup>;

    [Theory]
    [InlineData(typeof(NobodyFills), "Nobody fills F.Age")]
    [InlineData(typeof(NoId), "exactly one [ArrangeSets(Id = true)]")]
    [InlineData(typeof(OtherType), "different types")]
    [InlineData(typeof(HasField), "F.active is a field")]
    [InlineData(typeof(NoKind), "needs [ArrangeKind")]
    public void A_class_that_cannot_work_says_why(Type spec, string expected) =>
        Assert.Contains(expected, Assert.Throws<ResourceMapException>(() => ResourceMap.For(spec)).Message);
}
