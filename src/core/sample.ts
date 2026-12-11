// The sample log in public/examples/sample.ndjson: a small cloud deployment with retries and failures.
// `npm run sample` writes it; tests/sample.test.ts checks the committed file is what this makes.
import { toNdjson } from "./ndjson.ts";
import { Simulation } from "./sim/engine.ts";
import { cloudDeployment } from "./sim/scenarios.ts";

export const SAMPLE_T0 = Date.UTC(2026, 11, 11, 9, 0, 0);

export function sampleLog(): string {
  const sim = new Simulation(cloudDeployment, { maxNodes: 600, seed: 42, failureRate: 0.15, maxRetries: 1, fanOut: 4, concurrency: 12 }, SAMPLE_T0);
  const header = "# Resource Graph sample log, event format version 1. Made by `npm run sample` (src/core/sample.ts).\n";
  return header + toNdjson(sim.runToEnd());
}
