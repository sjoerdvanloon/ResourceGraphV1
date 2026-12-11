// Writes the arrange contract's JSON Schemas to public/schemas/, from src/core/arrange/contract.ts. The site serves
// them at /schemas/arrange-request.v1.json and /schemas/arrange-result.v1.json; tests/arrange-contract.test.ts fails
// when they are out of date.
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ARRANGE_REQUEST_SCHEMA, ARRANGE_RESULT_SCHEMA } from "../src/core/arrange/contract.ts";

export const SCHEMA_FILES = {
  "arrange-request.v1.json": ARRANGE_REQUEST_SCHEMA,
  "arrange-result.v1.json": ARRANGE_RESULT_SCHEMA,
};

export function schemaText(schema) {
  return `${JSON.stringify(schema, null, 2)}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = new URL("../public/schemas/", import.meta.url);
  await mkdir(dir, { recursive: true });
  for (const [name, schema] of Object.entries(SCHEMA_FILES)) {
    await writeFile(new URL(name, dir), schemaText(schema));
    console.log(`public/schemas/${name}`);
  }
}
