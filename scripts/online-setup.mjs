// Sets up the online database and the settings that follow from it, so nobody needs to see a password. Run it through
// Infisical, which hands over the owner's connection; it writes what it makes back there, and prints names and steps only.
//     npm run online:setup               the tables, and the role the worker connects as (arrange_worker) with a new
//                                        password: ARRANGE_DATABASE_URL. Put that in Render too, or the worker stops.
//     npm run online:setup -- --tables   only the tables: for a version that needs newer ones, before it is deployed.
//     npm run online:setup -- --site     the role of the site's server part (arrange_site) with a new password:
//                                        ARRANGE_SITE_DATABASE_URL, and the sign-in's settings that are not there yet.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";

const root = fileURLToPath(new URL("..", import.meta.url));
// Base64url: nothing in it can end the SQL text it goes in.
const random = () => randomBytes(32).toString("base64url");

/** Neon's direct address with a checked certificate, also when the one through its connection pooler was copied. */
export function directUrl(address) {
  const url = new URL(address);
  url.hostname = url.hostname.replace(/^(ep-[a-z0-9-]+)-pooler\./, "$1.");
  if (url.hostname.endsWith(".neon.tech")) url.search = "?sslmode=verify-full";
  return url.toString();
}

/** The same host and database as the owner's, with another role. */
export function roleUrl(ownerUrl, role, password) {
  const url = new URL(directUrl(ownerUrl));
  url.username = role;
  url.password = password;
  return url.toString();
}

/** Makes arrange_site, or gives it a new password. It manages keys, and cannot see a run. */
export async function makeSiteRole(ownerUrl, password, role = "arrange_site") {
  if (!/^[a-z_]{1,60}$/.test(role) || !/^[A-Za-z0-9_-]{20,}$/.test(password)) throw new Error("The role's name or password has characters that are not allowed.");
  const client = new pg.Client({ connectionString: directUrl(ownerUrl) });
  await client.connect();
  try {
    const { rowCount } = await client.query("select from pg_roles where rolname = $1", [role]);
    await client.query(`begin;
      ${rowCount ? "alter" : "create"} role ${role} with login password '${password}';
      grant usage on schema arrange to ${role};
      grant select, insert, update, delete on arrange.app_keys to ${role};
      commit;`);
  } finally {
    await client.end();
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** The value reaches the Infisical CLI as an argument of a child process whose output is thrown away. */
function save(name, value) {
  const saved = spawnSync("infisical", ["secrets", "set", `${name}=${value}`, "--env=prod", "--silent"], { cwd: root, stdio: "ignore" });
  if (saved.status !== 0) fail(`Could not write ${name} to Infisical (resourcegraph, prod). If it holds a password, nobody knows that now: run this again.`);
  console.log(`Wrote ${name} to Infisical (resourcegraph, prod).`);
}

function worker(owner, tablesOnly) {
  const password = tablesOnly ? "" : random();
  const made = spawnSync("dotnet", ["run", "-c", "Release", "--project", "dotnet/samples/CaseManagement.Worker", "--", "--migrate"], {
    cwd: root,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, ARRANGE_MIGRATION_DATABASE_URL: directUrl(owner), ARRANGE_WORKER_PASSWORD: password },
  });
  if (made.status !== 0) fail("The database was not set up.");
  if (tablesOnly) return;
  save("ARRANGE_DATABASE_URL", roleUrl(owner, "arrange_worker", password));
  console.log("Next: put the new ARRANGE_DATABASE_URL in Render. The worker cannot reach its database until then.");
}

async function site(owner) {
  const password = random();
  try {
    await makeSiteRole(owner, password);
  } catch (error) {
    fail(`The role arrange_site was not made: ${error.code ?? error.message}`);
  }
  save("ARRANGE_SITE_DATABASE_URL", roleUrl(owner, "arrange_site", password));
  const defaults = {
    ARRANGE_URL: "https://arrange.sjoerdvanloon.nl",
    SIGNIN_ISSUER: "https://auth.sjoerdvanloon.nl",
    SIGNIN_APP: "resourcegraph",
    APP_ORIGIN: "https://resourcegraph.sjoerdvanloon.nl",
    SIGNIN_SESSION_SECRET: random(),
  };
  for (const [name, value] of Object.entries(defaults)) if (!process.env[name]?.trim()) save(name, value);
  if (!process.env.ALLOWED_EMAILS?.trim()) console.log("Still missing in Infisical (resourcegraph, prod): ALLOWED_EMAILS, the addresses that may sign in.");
  console.log("Next: npm run online:settings:push, and then a deployment of the site.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const owner = (process.env.ARRANGE_MIGRATION_DATABASE_URL ?? "").trim();
  if (!owner) fail("ARRANGE_MIGRATION_DATABASE_URL is missing: put the database owner's connection string in Infisical (resourcegraph, prod) first.");
  if (process.argv.includes("--site")) await site(owner);
  else worker(owner, process.argv.includes("--tables"));
}
