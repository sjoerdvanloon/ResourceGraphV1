using ResourceGraph.Arranging;

namespace CaseManagement.Contracts;

// The classes the test project and the worker share. A spec says what a test wants; its final class is what it gets.

[ArrangeKind("userGroup")]
public sealed class UserGroupSpec : ISpecResource<FinalUserGroup>
{
    /// <summary>Left out: the arranger picks one.</summary>
    public string? Name { get; init; }
}

public sealed class FinalUserGroup : IFinalResource
{
    [ArrangeSets(Id = true)] public Guid GroupId { get; set; }
    [ArrangeSets] public string Name { get; set; } = "";

    /// <summary>The other side of <see cref="UserSpec.UserGroups"/>; never sent.</summary>
    [ArrangeLinkedFrom(typeof(UserSpec), nameof(UserSpec.UserGroups))] public FinalUser[] Members { get; set; } = [];
}

/// <summary>What a user spec and a final user have in common.</summary>
public interface IUser
{
    bool Active { get; }
    OutOfOffice? OutOfOffice { get; }
}

/// <summary>A plain value: sent inside the user, not a resource of its own.</summary>
public sealed record OutOfOffice(DateOnly From, DateOnly Until, string Message);

[ArrangeKind("user")]
public sealed class UserSpec : ISpecResource<FinalUser>, IUser
{
    public string? Name { get; init; }
    public bool Active { get; init; } = true;
    public OutOfOffice? OutOfOffice { get; init; }
    public List<Ref<FinalUserGroup>> UserGroups { get; init; } = [];
}

public sealed class FinalUser : IFinalResource, IUser
{
    [ArrangeSets(Id = true)] public Guid UserId { get; set; }
    [ArrangeSets] public string Name { get; set; } = "";
    [ArrangeSets(Secret = true)] public string Password { get; set; } = "";

    public bool Active { get; set; }
    public OutOfOffice? OutOfOffice { get; set; }
    public FinalUserGroup[] UserGroups { get; set; } = [];
}

[ArrangeKind("caseType")]
public sealed class CaseTypeSpec : ISpecResource<FinalCaseType>
{
    public required string Name { get; init; }
    /// <summary>The groups that may handle cases of this type.</summary>
    public List<Ref<FinalUserGroup>> HandledBy { get; init; } = [];
}

public sealed class FinalCaseType : IFinalResource
{
    [ArrangeSets(Id = true)] public Guid CaseTypeId { get; set; }
    [ArrangeSets] public string Name { get; set; } = "";
    public FinalUserGroup[] HandledBy { get; set; } = [];
}

[ArrangeKind("case")]
public sealed class CaseSpec : ISpecResource<FinalCase>
{
    public required string Subject { get; init; }
    public required Ref<FinalCaseType> CaseType { get; init; }
    public required Ref<FinalUser> Reporter { get; init; }
    public Ref<FinalUser>? Handler { get; init; }
}

public sealed class FinalCase : IFinalResource
{
    /// <summary>"C-0042", as the real system numbers it.</summary>
    [ArrangeSets(Id = true)] public string Number { get; set; } = "";
    public string Subject { get; set; } = "";
    public FinalCaseType? CaseType { get; set; }
    public FinalUser? Reporter { get; set; }
    public FinalUser? Handler { get; set; }
}
