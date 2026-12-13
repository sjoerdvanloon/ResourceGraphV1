// npm run blueprint:export: writes blueprint.json, what the code can do, from the source and not from this computer's
// settings. ArchitectureV1's Blueprints page reads it; tests/admin.test.ts fails when it is out of date.
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { toStatic } from "@sjoerdvanloon/blueprintkit";
import { appBlueprint } from "../server/modules.ts";

export const staticBlueprint = async () => `${JSON.stringify(toStatic(await appBlueprint()), null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(new URL("../blueprint.json", import.meta.url), await staticBlueprint());
  console.log("Wrote blueprint.json.");
}
