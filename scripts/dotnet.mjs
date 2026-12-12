// Runs the C# side with a database: `worker` starts the sample worker, `test` the C# tests.
// Without ARRANGE_DATABASE_URL it starts the PostgreSQL in compose.yaml and uses that.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const LOCAL = "postgres://resourcegraph:resourcegraph-local@127.0.0.1:55447/resourcegraph";
const COMMANDS = {
  worker: ["run", "--project", "dotnet/samples/CaseManagement.Worker"],
  test: ["test", "dotnet/ResourceGraph.Arranging.slnx"],
};

const [what, ...rest] = process.argv.slice(2);
if (!Object.hasOwn(COMMANDS, what)) {
  console.error(`Use: node scripts/dotnet.mjs ${Object.keys(COMMANDS).join(" | ")}`);
  process.exit(1);
}

const run = (command, args, env = process.env) => spawnSync(command, args, { cwd: root, stdio: "inherit", env }).status ?? 1;
const env = { ...process.env };
if (!env.ARRANGE_DATABASE_URL) {
  if (run("docker", ["compose", "up", "-d", "--wait"]) !== 0) {
    console.error("The local PostgreSQL did not start. Start Docker Desktop and try again, or set ARRANGE_DATABASE_URL.");
    process.exit(1);
  }
  env.ARRANGE_DATABASE_URL = LOCAL;
}
process.exit(run("dotnet", [...COMMANDS[what], ...rest], env));
