// Writes the arrange contract's JSON Schemas and the C# worker's OpenAPI contract to public/schemas/. The site serves them
// at /schemas/ (version 2 for blueprints, version 3 for typed graphs; version 1 stays as it was published).
// tests/arrange-contract.test.ts fails when they are out of date.
import { mkdir, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { ARRANGE_REQUEST_SCHEMA, ARRANGE_RESULT_SCHEMA } from "../src/core/arrange/contract.ts";
import { ARRANGE_OPENAPI } from "../src/core/arrange/openapi.ts";
import { TYPED_REQUEST_SCHEMA, TYPED_RESULT_SCHEMA } from "../src/core/arrange/typed.ts";

export const SCHEMA_FILES = {
  "arrange-request.v2.json": ARRANGE_REQUEST_SCHEMA,
  "arrange-result.v2.json": ARRANGE_RESULT_SCHEMA,
  "arrange-request.v3.json": TYPED_REQUEST_SCHEMA,
  "arrange-result.v3.json": TYPED_RESULT_SCHEMA,
  "arrange-openapi.v3.json": ARRANGE_OPENAPI,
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
