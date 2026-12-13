using CaseManagement.Contracts;
using ResourceGraph.Arranging;

// What a test project does: describe what it needs, arrange it, use the final objects, destroy it.
// Start the worker first (npm run worker), or set ARRANGE_URL and ARRANGE_KEY for one that is online.
//   --cases 200   a longer run, with time to open the link and watch it build up
//   --wait        press Enter before it is destroyed
//   --keep        leave everything there
var cases = Array.IndexOf(args, "--cases") is >= 0 and var at && at + 1 < args.Length ? int.Parse(args[at + 1]) : 12;
using var http = new HttpClient { BaseAddress = new Uri(Environment.GetEnvironmentVariable("ARRANGE_URL") is { Length: > 0 } url ? url : "http://127.0.0.1:5310/") };
if (Environment.GetEnvironmentVariable("ARRANGE_KEY") is { Length: > 0 } key) http.DefaultRequestHeaders.Authorization = new("Bearer", key);
var arranger = new ArrangeClient(http, new ArrangeClientOptions("test-03", new ArrangeScope(Pipeline: "local", Suite: "Case handling"))
{
    Options = new ArrangeOptions(Concurrency: 4),
    Started = run => Console.WriteLine($"Watch it live: {run.Watch}"),
});

var graph = new ArrangeGraph();
var support = graph.Add("support", new UserGroupSpec { Name = "Support" });
var managers = graph.Add("managers", new UserGroupSpec { Name = "Managers" });
var anna = graph.Add("anna", new UserSpec { UserGroups = { support, managers } });
var bram = graph.Add("bram", new UserSpec { UserGroups = { support }, OutOfOffice = new(new(2026, 12, 24), new(2027, 1, 2), "Back in January") });
var reporters = Enumerable.Range(1, 8).Select(n => graph.Add($"reporter-{n}", new UserSpec())).ToList();
var leave = graph.Add("leave", new CaseTypeSpec { Name = "Leave request", HandledBy = { support } });
var damage = graph.Add("damage", new CaseTypeSpec { Name = "Damage report", HandledBy = { support, managers } });
for (var n = 0; n < cases; n++)
    graph.Add(new CaseSpec { Subject = $"Case {n + 1}", CaseType = n % 3 == 0 ? damage : leave, Reporter = reporters[n % reporters.Count], Handler = n % 2 == 0 ? anna : bram });

var arranged = await arranger.ArrangeAsync(graph, "Case handling");
var made = arranged.Result.Resources.Count(r => r.Status == ResourceStatus.Created);
Console.WriteLine($"{arranged.Result.Status}: {made} of {graph.Count} made.");
foreach (var error in arranged.Errors) Console.WriteLine($"  {error}");

if (arranged.Ready)
{
    var user = arranged.Get(anna);
    Console.WriteLine($"{user.Name} has id {user.UserId} and a password of {user.Password.Length} characters, and is in {string.Join(" and ", user.UserGroups.Select(g => g.Name))}.");
    var group = arranged.Get(support);
    Console.WriteLine($"{group.Name} has the members {string.Join(" and ", group.Members.Select(m => m.Name))}; the first is the same object as the user: {ReferenceEquals(group.Members[0], user)}.");
}

if (made == 0 || args.Contains("--keep")) return;
if (args.Contains("--wait"))
{
    Console.WriteLine("Press Enter to destroy it.");
    Console.ReadLine();
}
var destroyed = await arranger.DestroyAsync(arranged);
Console.WriteLine($"{destroyed.Status}: {destroyed.Resources.Count(r => r.Status == ResourceStatus.Deleted)} of {destroyed.Resources.Count} deleted.");
foreach (var r in destroyed.Resources.Where(r => r.Error is not null)) Console.WriteLine($"  {r.Key}: {r.Error}");
