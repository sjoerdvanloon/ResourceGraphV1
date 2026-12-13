// Copies the site's settings from Infisical to its Vercel project (Production). All ten of Infisical's syncs are in use, so
// this is done by hand, after changing a value:
//     npm run online:settings:push
// Only names are printed. The running site keeps its old values until the next deployment. As in LibraryTrackerV1.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { settings } = JSON.parse(readFileSync(new URL("../settings.json", import.meta.url), "utf8"));
const value = (name) => (process.env[name] ?? "").trim();
const missing = settings.filter((s) => s.hosted === "required" && !value(s.name)).map((s) => s.name);
if (missing.length) {
  console.error(`Nothing copied. Missing in Infisical (resourcegraph, prod): ${missing.join(", ")}.`);
  process.exit(1);
}
for (const { name, hosted } of settings) {
  if (hosted === "forbidden" || !value(name)) continue;
  // On standard input, so the value is in no process list or history.
  const added = spawnSync("vercel", ["env", "add", name, "production", "--force"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), input: value(name), shell: true, stdio: ["pipe", "ignore", "ignore"],
  });
  if (added.status !== 0) {
    console.error(`FAILED  ${name}. Is the Vercel CLI signed in, and this folder linked to the project (vercel link)?`);
    process.exit(1);
  }
  console.log(`copied  ${name}`);
}
console.log("Done. The site uses them from its next deployment.");
