// Writes <outDir>/version.json at build time with HealthKit: the public build identity the AppCollection status page reads.
// Usage: node scripts/version-file.mjs <AppName> <outDir>
//
// Where the commit comes from, first one that is set:
//   VERCEL_GIT_COMMIT_SHA   a Vercel project connected to GitHub
//   BUILD_COMMIT            dotnet/Dockerfile (from RENDER_GIT_COMMIT), or `vercel deploy --build-env BUILD_COMMIT=…`: a CLI deployment has no git on Vercel
//   git rev-parse HEAD      a local build (HealthKit asks git itself)
import { join } from "node:path";
import { writeVersionFile } from "@sjoerdvanloon/healthkit/version-file";

const [app, outDir = "public"] = process.argv.slice(2);
if (!app) throw new Error("Usage: node scripts/version-file.mjs <AppName> <outDir>");
const out = join(outDir, "version.json");
const { VERCEL_GIT_COMMIT_SHA, VERCEL_GIT_COMMIT_REF, BUILD_COMMIT, BUILD_REF, BUILD_ENVIRONMENT } = process.env;
const info = await writeVersionFile({
  app,
  out,
  commit: VERCEL_GIT_COMMIT_SHA || BUILD_COMMIT || undefined,
  ref: VERCEL_GIT_COMMIT_REF || BUILD_REF || undefined,
  environment: process.env.VERCEL_ENV || BUILD_ENVIRONMENT || undefined,
});
console.log(`${out}: ${app} ${info.shortCommit ?? "(no commit)"}`);
