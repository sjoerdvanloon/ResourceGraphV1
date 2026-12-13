// The last step of `npm run build`: the site (dist/) and its server part as a deployment in Vercel's Build Output API
// (.vercel/output), so what goes online is what was built and checked here. As in LibraryTrackerV1's scripts/build.mjs.
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const out = at(".vercel/output");
const fn = `${out}/functions/api.func`;
await rm(out, { recursive: true, force: true });
await mkdir(fn, { recursive: true });
await cp(at("dist"), `${out}/static`, { recursive: true });

await build({
  entryPoints: [at("server/vercel.ts")],
  outfile: `${fn}/index.mjs`,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["pg-native"], // optional, and not installed
  // pg is CommonJS, which needs require() inside an ES module.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: "warning",
});
// Frankfurt, next to the database.
await writeFile(`${fn}/.vc-config.json`, JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", maxDuration: 30, regions: ["fra1"] }));
await writeFile(
  `${out}/config.json`,
  JSON.stringify({
    version: 3,
    routes: [
      { src: "/(.*)", headers: { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin", "X-Frame-Options": "DENY" }, continue: true },
      { src: "/version.json", headers: { "Cache-Control": "no-store" }, continue: true },
      { src: "/assets/(.*)", headers: { "Cache-Control": "public, max-age=31536000, immutable" }, continue: true },
      { handle: "filesystem" },
      { src: "/api/(.*)", dest: "/api" },
      { src: "/admin(?:/.*)?", dest: "/admin.html" },
    ],
  }),
);
console.log("Built .vercel/output: the site and the function behind /api/.");
