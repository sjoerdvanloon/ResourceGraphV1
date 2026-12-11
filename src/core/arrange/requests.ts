// What the Runs list says about a saved run: is it an arrange or a destroy, where did it come from, how did it end.
// And a graph from a result file that carries no events, so even that opens as a picture.
import type { ArrangeResult } from "./contract.ts";
import { ARRANGE_PREFIX } from "./history.ts";
import type { GraphEvent, ResourceState } from "../events.ts";
import type { RunMeta } from "../runs.ts";

/** The scenario of a saved destroy run: `destroy:<arrangement id>` (empty when the arrangement is unknown). */
export const DESTROY_PREFIX = "destroy:";

export type RunKind = "arrange" | "destroy";

export function actionOf(meta: Pick<RunMeta, "scenario">): RunKind | undefined {
  if (meta.scenario?.startsWith(ARRANGE_PREFIX)) return "arrange";
  if (meta.scenario?.startsWith(DESTROY_PREFIX)) return "destroy";
  return undefined;
}

/** Where a run came from, in a few words. */
export function runSourceLabel(meta: Pick<RunMeta, "name" | "source" | "settings" | "scenario">): string {
  if (/ · (request|result) /.test(meta.name)) return meta.source === "recorded" ? "Request (runner)" : "Request (simulated)";
  if (actionOf(meta) && meta.settings?.pipeline !== undefined) return `Pipeline ${meta.settings.pipeline} (simulated)`;
  return { simulated: "Simulation", replayed: "Event log", live: "Live stream", recorded: "Runner" }[meta.source] ?? meta.source;
}

export type RunStatus = "running" | "ready" | "destroyed" | "failed" | "done";

export const RUN_STATUS_LABELS: Record<RunStatus, string> = { running: "Running", ready: "Ready", destroyed: "Destroyed", failed: "Failed", done: "Done" };
export const RUN_STATUS_TONES: Record<RunStatus, "good" | "bad" | "info" | "muted"> = { running: "info", ready: "good", destroyed: "muted", failed: "bad", done: "good" };

/** How a finished run ended: failed when a call failed for good, else ready (arrange), destroyed or done. */
export function runStatus(meta: Pick<RunMeta, "summary" | "scenario">): RunStatus {
  if (meta.summary.failed > 0) return "failed";
  const action = actionOf(meta);
  return action === "arrange" ? "ready" : action === "destroy" ? "destroyed" : "done";
}

/**
 * The events of a result: its own when it has them, else a graph made from its resources (each in its final state),
 * so a result without events still opens as a picture with its handover.
 */
export function eventsFromResult(result: ArrangeResult): GraphEvent[] {
  if (result.events?.length) return [...result.events];
  const ts = Date.parse(result.endedAt ?? result.startedAt ?? "") || 0;
  const action = result.action ?? "arrange";
  const events: GraphEvent[] = [{ event: "run.info", ts, name: `${result.arrangement.name} · result ${result.requestId}`, source: "recorded", action, arrangement: result.arrangement.id || undefined, request: result.requestId }];
  for (const r of result.resources) {
    const state: ResourceState = r.action === "failed" ? "failed" : r.action === "deleted" ? "deleted" : "done";
    events.push({ event: "resource.discovered", ts, id: r.key, type: r.kind, label: r.name, state });
    events.push({ event: "arrange.item", ts, key: r.key, node: r.node, kind: r.kind, name: r.name, externalId: r.externalId, action: r.action, via: r.via });
  }
  return events;
}
