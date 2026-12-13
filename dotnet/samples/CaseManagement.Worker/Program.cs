using CaseManagement.Worker;
using ResourceGraph.Arranging.Postgres;
using ResourceGraph.Arranging.Worker;

// The worker: your arrangers behind /api/arrange, on this computer only. Results hold passwords and there is no sign-in
// yet, so it listens on 127.0.0.1 (see ArrangingOptions.AllowRemoteCallers before changing that).
var builder = WebApplication.CreateBuilder(args);
if (builder.Configuration["urls"] is null) builder.WebHost.UseUrls("http://127.0.0.1:5310");

builder.Services.AddSingleton(new FakeCaseApiOptions());
builder.Services.AddSingleton<ICaseApi, FakeCaseApi>();
var arranging = builder.Services.AddArranging()
    .Add<UserGroupArranger>()
    .Add<UserArranger>()
    .Add<CaseTypeArranger>()
    .Add<CaseArranger>();

var database = builder.Configuration["ARRANGE_DATABASE_URL"];
if (!string.IsNullOrEmpty(database)) arranging.SaveInPostgres(database);

var app = builder.Build();
if (string.IsNullOrEmpty(database)) app.Logger.LogWarning("ARRANGE_DATABASE_URL is not set: runs are kept in memory and gone when the worker stops. \"npm run worker\" starts it with a local PostgreSQL.");
else app.Logger.LogInformation("Runs are saved in PostgreSQL.");
app.MapArranging();
app.MapArrangingHealth("resourcegraph-worker");
app.Run();

/// <summary>For the tests' WebApplicationFactory.</summary>
public partial class Program;
