using CaseManagement.Contracts;
using ResourceGraph.Arranging.Worker;

namespace CaseManagement.Worker;

public sealed class UserGroupArranger(ICaseApi api) : IArranger<UserGroupSpec, FinalUserGroup>
{
    public async Task<FinalUserGroup> CreateAsync(UserGroupSpec spec, ArrangeContext context)
    {
        var name = context.UniqueName(spec.Name);
        return new() { GroupId = await Call.Retryable(() => api.CreateGroup(name)), Name = name };
    }

    public Task DeleteAsync(FinalUserGroup group, ArrangeContext context) => Call.Retryable(() => api.Delete(group.GroupId.ToString()));
}

public sealed class UserArranger(ICaseApi api) : IArranger<UserSpec, FinalUser>
{
    public async Task<FinalUser> CreateAsync(UserSpec spec, ArrangeContext context)
    {
        var name = context.UniqueName(spec.Name);
        var password = context.NewPassword();
        var groups = spec.UserGroups.Select(g => context.Get(g).GroupId).ToList();
        var id = await Call.Retryable(() => api.CreateUser(name, password, spec.Active, groups));
        return new() { UserId = id, Name = name, Password = password };
    }

    public Task DeleteAsync(FinalUser user, ArrangeContext context) => Call.Retryable(() => api.Delete(user.UserId.ToString()));
}

public sealed class CaseTypeArranger(ICaseApi api) : IArranger<CaseTypeSpec, FinalCaseType>
{
    public async Task<FinalCaseType> CreateAsync(CaseTypeSpec spec, ArrangeContext context)
    {
        var name = context.UniqueName(spec.Name);
        var groups = spec.HandledBy.Select(g => context.Get(g).GroupId).ToList();
        return new() { CaseTypeId = await Call.Retryable(() => api.CreateCaseType(name, groups)), Name = name };
    }

    public Task DeleteAsync(FinalCaseType type, ArrangeContext context) => Call.Retryable(() => api.Delete(type.CaseTypeId.ToString()));
}

public sealed class CaseArranger(ICaseApi api) : IArranger<CaseSpec, FinalCase>
{
    public async Task<FinalCase> CreateAsync(CaseSpec spec, ArrangeContext context)
    {
        Guid? handler = spec.Handler is { } h ? context.Get(h).UserId : null;
        return new() { Number = await Call.Retryable(() => api.CreateCase(spec.Subject, context.Get(spec.CaseType).CaseTypeId, context.Get(spec.Reporter).UserId, handler)) };
    }

    public Task DeleteAsync(FinalCase @case, ArrangeContext context) => Call.Retryable(() => api.Delete(@case.Number));
}

internal static class Call
{
    /// <summary>Only "busy" may be tried again: then the API did nothing. After a timeout the user might exist already.</summary>
    public static async Task<T> Retryable<T>(Func<Task<T>> call)
    {
        try { return await call(); }
        catch (CaseApiBusyException busy) { throw new ArrangeRetryException(busy.Message, busy); }
    }

    public static Task Retryable(Func<Task> call) => Retryable(async () => { await call(); return true; });
}
