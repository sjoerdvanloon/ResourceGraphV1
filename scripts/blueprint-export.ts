// npm run blueprint:export: writes the two committed files that describe Resource Graph to other repositories.
//   blueprint.json   what the code can do, from the source and not from this computer's settings (ArchitectureV1's
//                    Blueprints page reads it)
//   interfaces.json  its API: the site's routes and the C# worker's (the library tracker reads it)
// Neither is served. tests/admin.test.ts fails when one is out of date.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { toStatic } from "@sjoerdvanloon/blueprintkit";
import { describeInterfaces, interfacesJson } from "@sjoerdvanloon/blueprintkit/interfaces";
import { appBlueprint, ROUTES } from "../server/modules.ts";
import { ARRANGE_OPENAPI, ARRANGE_OPENAPI_FILE, ARRANGE_OPENAPI_URL } from "../src/core/arrange/openapi.ts";

const WORKER = new URL("../dotnet/src/ResourceGraph.Arranging.Worker/Arranging.cs", import.meta.url);

/** The worker's routes as Arranging.cs maps them: other systems call these, on the worker's own address. */
export function workerRoutes(source: string): string[] {
  const group = /MapGroup\("([^"]+)"\)/.exec(source)?.[1];
  const mapped = [...source.matchAll(/group\.Map(?:Get|Post|Put|Patch|Delete)\("([^"]*)"/g)].map((match) => match[1]);
  if (!group || !mapped.length) throw new Error("No routes found in Arranging.cs: workerRoutes no longer reads how it maps them.");
  return [...new Set(mapped)].map((path) => (path ? `${group}/${path}` : group));
}

/** The files' texts as the source describes them now. */
export async function exportedFiles(): Promise<[name: string, text: string][]> {
  const interfaces = describeInterfaces({
    app: "ResourceGraph",
    routes: [...ROUTES, ...workerRoutes(await readFile(WORKER, "utf8"))],
    contracts: [{ file: ARRANGE_OPENAPI_FILE, url: ARRANGE_OPENAPI_URL, document: ARRANGE_OPENAPI }],
    // The admin page's API (AdminKit), and the key the site's own page gets to read the worker.
    own: ["/api/admin", "/api/worker-key"],
  });
  return [
    ["blueprint.json", `${JSON.stringify(toStatic(await appBlueprint()), null, 2)}\n`],
    ["interfaces.json", interfacesJson(interfaces)],
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [name, text] of await exportedFiles()) await writeFile(new URL(`../${name}`, import.meta.url), text);
  console.log("Wrote blueprint.json and interfaces.json.");
}
