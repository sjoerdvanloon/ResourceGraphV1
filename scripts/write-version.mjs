// Writes <outDir>/version.json at build time: the public build identity read by the
// AppCollection status page (HealthKit 0.3 version schema, dependency-free copy; the same
// script as in MeepleMentorV1 and ErrorLogV1, plus BUILD_COMMIT for a build by hand with the Vercel CLI).
// Usage: node scripts/write-version.mjs <AppName> <outDir>
//
// Where the commit comes from, first one that is set:
//   VERCEL_GIT_COMMIT_SHA   a Vercel project connected to GitHub
//   BUILD_COMMIT            dotnet/Dockerfile (from RENDER_GIT_COMMIT), or `vercel deploy --build-env BUILD_COMMIT=…`: a CLI deployment has no git on Vercel
//   git rev-parse HEAD      a local build
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const [app, outDir = "public"] = process.argv.slice(2);
if (!app) throw new Error("Usage: node scripts/write-version.mjs <AppName> <outDir>");
const env = process.env;
let commit = env.VERCEL_GIT_COMMIT_SHA || env.BUILD_COMMIT || "";
if (!commit) { try { commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* no git: no commit */ } }
commit = /^[0-9a-f]{7,40}$/i.test(commit) ? commit.toLowerCase() : null;
let version = null;
try { version = JSON.parse(await readFile("package.json", "utf8")).version ?? null; } catch { /* no package.json version */ }
const info = {
  schema: 1,
  app,
  version,
  commit,
  shortCommit: commit ? commit.slice(0, 7) : null,
  ref: env.VERCEL_GIT_COMMIT_REF || env.BUILD_REF || null,
  environment: env.VERCEL_ENV || env.BUILD_ENVIRONMENT || null,
  builtAt: new Date().toISOString(),
};
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, "version.json"), JSON.stringify(info, null, 2) + "\n");
console.log(`${join(outDir, "version.json")}: ${app} ${info.shortCommit ?? "(no commit)"}`);
