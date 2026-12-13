// Runs the C# side with a database: `worker` starts the sample worker, `key` makes a key for it, `test` the C# tests.
// Without ARRANGE_DATABASE_URL it starts the PostgreSQL in compose.yaml and uses that.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const LOCAL = "postgres://resourcegraph:resourcegraph-local@127.0.0.1:55447/resourcegraph";
const COMMANDS = {
  worker: ["run", "--project", "dotnet/samples/CaseManagement.Worker"],
  // Release: a worker that is running from this folder keeps the files of the other build locked.
  key: ["run", "-c", "Release", "-v", "q", "--project", "dotnet/samples/CaseManagement.Worker", "--", "--new-key"],
  test: ["test", "dotnet/ResourceGraph.Arranging.slnx"],
};

const [what, ...rest] = process.argv.slice(2);
if (!Object.hasOwn(COMMANDS, what)) {
  console.error(`Use: node scripts/dotnet.mjs ${Object.keys(COMMANDS).join(" | ")}`);
  process.exit(1);
}

const run = (command, args, env = process.env) => spawnSync(command, args, { cwd: root, stdio: "inherit", env }).status ?? 1;
const env = { ...process.env };
// Only the owner may make keys in the online database.
if (what === "key" && env.ARRANGE_MIGRATION_DATABASE_URL) env.ARRANGE_DATABASE_URL = env.ARRANGE_MIGRATION_DATABASE_URL;
if (!env.ARRANGE_DATABASE_URL) {
  // Its output goes to the error stream, so `key` writes nothing but the key.
  if (spawnSync("docker", ["compose", "up", "-d", "--wait"], { cwd: root, stdio: ["ignore", 2, 2] }).status !== 0) {
    console.error("The local PostgreSQL did not start. Start Docker Desktop and try again, or set ARRANGE_DATABASE_URL.");
    process.exit(1);
  }
  env.ARRANGE_DATABASE_URL = LOCAL;
}
if (what !== "key") process.exit(run("dotnet", [...COMMANDS[what], ...rest], env));
// Often piped to the clipboard or a variable, so it writes the key or nothing there: a build error goes to the error stream.
const made = spawnSync("dotnet", [...COMMANDS.key, ...rest], { cwd: root, stdio: ["inherit", "pipe", "inherit"], env, encoding: "utf8" });
const key = made.status === 0 ? /^rgk_[A-Za-z0-9_-]{43}$/m.exec(made.stdout.replaceAll("\r", ""))?.[0] : undefined;
if (key) console.log(key);
else console.error(made.stdout || "No key was made.");
process.exit(key ? 0 : 1);
