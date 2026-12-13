using CaseManagement.Worker;
using ResourceGraph.Arranging.Postgres;
using ResourceGraph.Arranging.Worker;

// The worker: your arrangers behind /api/arrange. Results hold passwords, so without ARRANGE_REQUIRE_KEYS it answers this
// computer only.
//   --migrate   makes or updates the tables with ARRANGE_MIGRATION_DATABASE_URL and stops (npm run online:setup)
//   --new-key <name> [--rights arrange:run,arrange:destroy] [--days 90]   makes a key, writes it once and stops
var builder = WebApplication.CreateBuilder(args);
if (builder.Configuration["urls"] is null) builder.WebHost.UseUrls("http://127.0.0.1:5310");

builder.Services.AddSingleton(new FakeCaseApiOptions());
builder.Services.AddSingleton<ICaseApi, FakeCaseApi>();
var requireKeys = builder.Configuration["ARRANGE_REQUIRE_KEYS"] switch
{
    null or "" or "off" => false,
    "on" => true,
    _ => throw new InvalidOperationException("ARRANGE_REQUIRE_KEYS must be \"on\" or \"off\"."),
};
var arranging = builder.Services.AddArranging(options => options.RequireKeys = requireKeys)
    .Add<UserGroupArranger>()
    .Add<UserArranger>()
    .Add<CaseTypeArranger>()
    .Add<CaseArranger>();

if (args.Contains("--migrate"))
{
    if (builder.Configuration["ARRANGE_MIGRATION_DATABASE_URL"] is not { Length: > 0 } owner) throw new InvalidOperationException("ARRANGE_MIGRATION_DATABASE_URL must be set: the connection of the database's owner.");
    await using var store = new PostgresRunStore(owner);
    await store.OpenAsync(TimeSpan.FromSeconds(30), default);
    Console.WriteLine("The tables are up to date.");
    // Only scripts/online-setup.mjs sets this, for this one process.
    if (Environment.GetEnvironmentVariable("ARRANGE_WORKER_PASSWORD") is not { Length: > 0 } password) return;
    await store.MakeRoleAsync("arrange_worker", password);
    Console.WriteLine("The role arrange_worker is there, with a new password.");
    return;
}

var database = builder.Configuration["ARRANGE_DATABASE_URL"];
if (!string.IsNullOrEmpty(database)) arranging.SaveInPostgres(database);
else if (requireKeys) throw new InvalidOperationException("ARRANGE_REQUIRE_KEYS is on, so ARRANGE_DATABASE_URL must be set: the keys are in the database.");

if (builder.Configuration["new-key"] is { } keyName)
{
    if (string.IsNullOrEmpty(database)) throw new InvalidOperationException("ARRANGE_DATABASE_URL must be set: the keys are in the database.");
    await using var store = new PostgresRunStore(database);
    await store.OpenAsync(TimeSpan.FromSeconds(30), default);
    var rights = (builder.Configuration["rights"] ?? string.Join(',', ArrangeRights.All)).Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
    // Only the key on standard output, so it can go straight to the clipboard or a secrets store.
    Console.Error.WriteLine($"A key for \"{keyName}\" with {string.Join(", ", rights)}. It is not shown again.");
    Console.Out.Write(await ArrangeKey.CreateAsync(store, keyName, rights, DateTimeOffset.UtcNow.AddDays(builder.Configuration.GetValue("days", 90)), "command line"));
    return;
}

var app = builder.Build();
if (string.IsNullOrEmpty(database)) app.Logger.LogWarning("ARRANGE_DATABASE_URL is not set: runs are kept in memory and gone when the worker stops. \"npm run worker\" starts it with a local PostgreSQL.");
else app.Logger.LogInformation("Runs are saved in PostgreSQL.");
app.MapArranging();
app.MapArrangingHealth("resourcegraph-worker");
// Written when the container is built (Dockerfile): which commit runs.
var version = Path.Combine(AppContext.BaseDirectory, "version.json");
app.MapGet("/version.json", (HttpContext http) =>
{
    http.Response.Headers.CacheControl = "no-store";
    http.Response.Headers.AccessControlAllowOrigin = "*";
    return File.Exists(version) ? Results.File(version, "application/json") : Results.NotFound();
});
app.Run();

/// <summary>For the tests' WebApplicationFactory.</summary>
public partial class Program;
