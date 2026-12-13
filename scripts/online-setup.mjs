// Sets up the online worker's database, so nobody needs to see its password: makes or updates the tables, makes the role
// the worker connects as (arrange_worker) or gives it a new password, and writes that connection to Infisical as
// ARRANGE_DATABASE_URL. Run it through Infisical, which hands over the owner's connection:
//     npm run online:setup
// With --tables it only updates the tables: for a version that needs newer ones, before that version is deployed.
// Prints names and steps only. After a new password: put the new ARRANGE_DATABASE_URL in Render too.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROLE = "arrange_worker";
const root = fileURLToPath(new URL("..", import.meta.url));
const tablesOnly = process.argv.includes("--tables");
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

/** Neon's direct address with a checked certificate, also when the one through its connection pooler was copied. */
export function directUrl(address) {
  const url = new URL(address);
  url.hostname = url.hostname.replace(/^(ep-[a-z0-9-]+)-pooler\./, "$1.");
  url.search = "?sslmode=verify-full";
  return url.toString();
}

/** The same host and database as the owner's, with the worker's role. */
export function workerUrl(ownerUrl, password) {
  const url = new URL(directUrl(ownerUrl));
  url.username = ROLE;
  url.password = password;
  return url.toString();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const owner = (process.env.ARRANGE_MIGRATION_DATABASE_URL ?? "").trim();
  if (!owner) fail("ARRANGE_MIGRATION_DATABASE_URL is missing: put the database owner's connection string in Infisical (resourcegraph, prod) first.");
  // Base64url: nothing in it can end the SQL text it goes in.
  const password = tablesOnly ? "" : randomBytes(32).toString("base64url");
  const made = spawnSync("dotnet", ["run", "--project", "dotnet/samples/CaseManagement.Worker", "--", "--migrate"], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, ARRANGE_MIGRATION_DATABASE_URL: directUrl(owner), ARRANGE_WORKER_PASSWORD: password },
  });
  if (made.status !== 0) fail("The database was not set up.");
  if (!tablesOnly) {
    // The value reaches the Infisical CLI as an argument of a child process whose output is thrown away.
    const saved = spawnSync("infisical", ["secrets", "set", `ARRANGE_DATABASE_URL=${workerUrl(owner, password)}`, "--env=prod", "--silent"], { cwd: root, stdio: "ignore" });
    if (saved.status !== 0) fail("Could not write ARRANGE_DATABASE_URL to Infisical (resourcegraph, prod). Nobody knows the role's password now: run this again.");
    console.log("Wrote ARRANGE_DATABASE_URL to Infisical (resourcegraph, prod). Next: put it in Render.");
  }
}
