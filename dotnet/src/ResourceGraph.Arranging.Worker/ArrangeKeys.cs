using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace ResourceGraph.Arranging.Worker;

/// <summary>What a key may do. Every working key may read: the runs, their events and results without secrets.</summary>
public static class ArrangeRights
{
    public const string Read = "arrange:read";
    public const string Run = "arrange:run";
    public const string Destroy = "arrange:destroy";
    public static readonly IReadOnlyList<string> All = [Read, Run, Destroy];
}

/// <summary>Looks up the keys that callers send. Only hashes are kept.</summary>
public interface IArrangeKeys
{
    /// <summary>The rights of the working key with this hash, and counts its use. Null when there is none, or it expired or was revoked.</summary>
    Task<IReadOnlyList<string>?> UseAsync(string hash, CancellationToken ct);

    /// <summary>Saves a new key.</summary>
    Task AddAsync(string name, string hash, string prefix, IReadOnlyList<string> rights, DateTimeOffset expires, string createdBy, CancellationToken ct);
}

/// <summary>
/// Keys in the format of AppKeys (github.com/sjoerdvanloon/AppKeysV1), which is TypeScript: a prefix and 32 random bytes
/// in base64url; the lowercase hex SHA-256 of the whole key is what is kept. So its admin page can manage them.
/// </summary>
public static partial class ArrangeKey
{
    public const string Prefix = "rgk_";

    [GeneratedRegex("^rgk_[A-Za-z0-9_-]{43}$")]
    private static partial Regex Shape();

    public static string New() => Prefix + Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)).Replace('+', '-').Replace('/', '_').TrimEnd('=');

    public static string Hash(string key) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(key)));

    /// <summary>The key in an Authorization header, or null when there is none of this shape.</summary>
    internal static string? FromHeader(string header)
    {
        const string scheme = "Bearer ";
        var key = header.StartsWith(scheme, StringComparison.OrdinalIgnoreCase) ? header[scheme.Length..].Trim() : "";
        return Shape().IsMatch(key) ? key : null;
    }

    /// <summary>Makes a key and saves its hash. The key itself is only returned here, once.</summary>
    public static async Task<string> CreateAsync(IArrangeKeys keys, string name, IReadOnlyList<string> rights, DateTimeOffset expires, string createdBy, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 100) throw new ArgumentException("A key needs a name of 1 to 100 characters.");
        if (rights.Count == 0 || rights.Distinct().Count() != rights.Count || rights.Except(ArrangeRights.All).Any()) throw new ArgumentException($"A key needs one or more of these rights: {string.Join(", ", ArrangeRights.All)}.");
        if (expires <= DateTimeOffset.UtcNow) throw new ArgumentException("A key must expire in the future.");
        var key = New();
        await keys.AddAsync(name.Trim(), Hash(key), key[..10], rights, expires, createdBy, ct);
        return key;
    }
}
