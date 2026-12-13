// Checks that every setting in settings.json marked "required" (or required where it is hosted) is set,
// and that .env.example lists exactly the names in settings.json. Names what is missing instead of failing later.
// Only a production build on Vercel needs them: a preview has no sign-in, and the site works without one.
import { readFile } from "node:fs/promises";

const { settings } = JSON.parse(await readFile(new URL("../settings.json", import.meta.url), "utf8"));
const example = await readFile(new URL("../.env.example", import.meta.url), "utf8");
const exampleNames = new Set(example.split(/\r?\n/).map((l) => /^([A-Z0-9_]+)=/.exec(l)?.[1]).filter(Boolean));
const hosted = Boolean(process.env.VERCEL);
const production = process.env.VERCEL_ENV === "production";
const problems = [];

for (const s of settings) {
  if (!exampleNames.has(s.name)) problems.push(`${s.name} is in settings.json but not in .env.example`);
  const required = s.hosted === "required" ? production : s.required === true;
  if (required && !process.env[s.name]) problems.push(`${s.name} is not set: ${s.description}`);
  if (s.hosted === "forbidden" && hosted && process.env[s.name]) problems.push(`${s.name} must not be set when hosted`);
}
for (const name of exampleNames)
  if (!settings.some((s) => s.name === name)) problems.push(`${name} is in .env.example but not in settings.json`);

if (problems.length) {
  console.error("Settings check failed:\n  " + problems.join("\n  "));
  process.exit(1);
}
console.log(`Settings check: ${settings.length} setting(s), all fine.`);
