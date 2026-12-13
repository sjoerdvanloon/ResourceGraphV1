// npm run errorlog:policy: prints what ErrorLog may expect from this release (routes, codes, release). ErrorLog refuses
// anything else, so register it again after a new route or version.
import { createErrors } from "../server/modules.ts";

console.log(JSON.stringify(createErrors({}).registration(), null, 2));
