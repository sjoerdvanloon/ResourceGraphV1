// Writes public/examples/sample.ndjson from src/core/sample.ts (Node ≥ 22.18 strips the TypeScript types itself).
import { mkdir, writeFile } from "node:fs/promises";
import { sampleLog } from "../src/core/sample.ts";

const target = new URL("../public/examples/sample.ndjson", import.meta.url);
await mkdir(new URL(".", target), { recursive: true });
const text = sampleLog();
await writeFile(target, text);
console.log(`public/examples/sample.ndjson: ${text.split("\n").length - 2} events`);
