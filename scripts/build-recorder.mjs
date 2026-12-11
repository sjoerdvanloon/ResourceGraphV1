// Builds public/recorder.mjs from recorder/recorder.ts: Node strips the TypeScript types, nothing else changes.
// The site serves it at /recorder.mjs; tests/recorder.test.ts fails when it is out of date.
import { readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { pathToFileURL } from "node:url";

const source = new URL("../recorder/recorder.ts", import.meta.url);
const target = new URL("../public/recorder.mjs", import.meta.url);

export async function buildRecorder() {
  const ts = await readFile(source, "utf8");
  const js = stripTypeScriptTypes(ts, { mode: "strip" })
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return `// Generated from recorder/recorder.ts by \`npm run recorder\`; do not edit.\n${js}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = await buildRecorder();
  await writeFile(target, text);
  console.log(`public/recorder.mjs: ${text.length} bytes`);
}
