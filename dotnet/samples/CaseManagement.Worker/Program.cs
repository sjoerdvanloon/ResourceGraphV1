using CaseManagement.Worker;
using ResourceGraph.Arranging.Worker;

// The worker: your arrangers behind /api/arrange, on this computer only. Results hold passwords and there is no sign-in
// yet, so it listens on 127.0.0.1 (see ArrangingOptions.AllowRemoteCallers before changing that).
var builder = WebApplication.CreateBuilder(args);
if (builder.Configuration["urls"] is null) builder.WebHost.UseUrls("http://127.0.0.1:5310");

builder.Services.AddSingleton(new FakeCaseApiOptions());
builder.Services.AddSingleton<ICaseApi, FakeCaseApi>();
builder.Services.AddArranging()
    .Add<UserGroupArranger>()
    .Add<UserArranger>()
    .Add<CaseTypeArranger>()
    .Add<CaseArranger>();

var app = builder.Build();
app.MapArranging();
app.Run();

/// <summary>For the tests' WebApplicationFactory.</summary>
public partial class Program;
