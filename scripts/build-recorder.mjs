// Builds the recorder and the arrange runner for plain JavaScript: Node strips the TypeScript types and the imports
// point at the built files; nothing else changes. The site serves them at /recorder.mjs, /arrange.mjs,
// /arrange-contract.mjs and /arrange-blueprint.mjs (download all four next to each other). tests/recorder.test.ts and
// tests/arrange-runner.test.ts fail when they are out of date.
import { readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

/** Source (from the repo root) → built file in public/. */
export const MODULES = {
  "recorder/recorder.ts": "recorder.mjs",
  "recorder/arrange.ts": "arrange.mjs",
  "src/core/arrange/contract.ts": "arrange-contract.mjs",
  "src/core/arrange/blueprint.ts": "arrange-blueprint.mjs",
};

const root = new URL("../", import.meta.url);

/** The built text of one module: its relative imports of other modules point at their built files. */
export async function buildModule(source) {
  const ts = await readFile(new URL(source, root), "utf8");
  const dir = new URL(source, root);
  const js = stripTypeScriptTypes(ts, { mode: "strip" })
    .replace(/(from\s+")(\.{1,2}\/[^"]+\.ts)(")/g, (all, a, spec, b) => {
      const target = new URL(spec, dir).href.slice(root.href.length);
      const built = MODULES[target];
      if (!built) throw new Error(`${source} imports ${spec}, which is not built (add it to MODULES)`);
      return `${a}./${built}${b}`;
    })
    .split("\n")
    .map((line) => line.trimEnd())
    // An import whose type names were stripped keeps their room as spaces: close it up.
    .map((line) => (/^import |^ {2}[\w, ]*$/.test(line) && /\s{3,}/.test(line) ? line.replace(/\s{2,}/g, " ").replace(/,\s*}/, " }").replace(/^ (?=\w)/, "  ") : line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return `// Generated from ${source} by \`npm run recorder\`; do not edit.\n${js}`;
}

export async function buildRecorder() {
  return buildModule("recorder/recorder.ts");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [source, built] of Object.entries(MODULES)) {
    const text = await buildModule(source);
    await writeFile(new URL(`public/${built}`, root), text);
    console.log(`public/${built}: ${text.length} bytes`);
  }
}
