// The runs a C# worker keeps (dotnet/, GET /api/arrange): its address, its list, and the address of one run's events.
import type { RunKind, RunStatus } from "./requests.ts";

export const DEFAULT_WORKER = "http://127.0.0.1:5310";

/** One run in a worker's list. */
export interface WorkerRun {
  id: string;
  name: string;
  action: RunKind;
  status: RunStatus | "queued";
  environment: string;
  createdAt: string;
  durationMs?: number;
  resources: number;
  /** For an arrange run: what it made and no later run deleted. Left out by a worker that does not say. */
  stillThere?: number;
  /** The newest run that deleted something this run made. */
  destroyedBy?: string;
}

const RUN_ID = /^[0-9a-f]{32}$/;
const STATUSES = ["queued", "running", "ready", "failed", "destroyed"] as const;

/** A worker's address as someone types it, without a path: "127.0.0.1:5310" becomes "http://127.0.0.1:5310". */
export function workerAddress(text: string): string | null {
  const trimmed = text.trim();
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export const listAddress = (worker: string): string => `${worker}/api/arrange`;
export const eventsAddress = (worker: string, id: string): string => `${worker}/api/arrange/${id}/events`;

/** The id under which this browser keeps a worker's run, so opening it again does not add a copy; null for another stream. */
export function savedRunId(stream: string): string | null {
  const id = /\/api\/arrange\/([0-9a-f]{32})\/events$/.exec(stream)?.[1];
  return id ? `worker-${id}` : null;
}

/** What a later destroy left of a run, in words; null when none of it was destroyed. */
export function destroyedLabel(run: WorkerRun): string | null {
  if (!run.destroyedBy) return null;
  return run.stillThere ? `Partly destroyed, ${run.stillThere} left` : "Destroyed";
}

/** Reads the list. What another program sends is not trusted: an entry that makes no sense is left out. */
export function parseWorkerRuns(value: unknown): WorkerRun[] | null {
  const list = (value as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(list)) return null;
  return list.flatMap((r: Record<string, unknown> | null): WorkerRun[] => {
    const status = STATUSES.find((s) => s === r?.status);
    const created = typeof r?.createdAt === "string" ? Date.parse(r.createdAt) : NaN;
    if (!r || !status || typeof r.runId !== "string" || !RUN_ID.test(r.runId) || (r.action !== "arrange" && r.action !== "destroy") || Number.isNaN(created)) return [];
    const time = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);
    const took = time(r.endedAt) - time(r.startedAt);
    const gone = r.action === "arrange" && typeof r.stillThere === "number" && r.stillThere >= 0 && typeof r.destroyedBy === "string" && RUN_ID.test(r.destroyedBy);
    return [
      {
        id: r.runId,
        name: String(r.name ?? r.requestId ?? r.runId).slice(0, 120),
        action: r.action,
        status,
        environment: typeof r.environment === "string" ? r.environment.slice(0, 100) : "",
        createdAt: new Date(created).toISOString(),
        durationMs: took >= 0 ? took : undefined,
        resources: typeof r.resources === "number" && r.resources >= 0 ? r.resources : 0,
        ...(gone ? { stillThere: r.stillThere as number, destroyedBy: r.destroyedBy as string } : {}),
      },
    ];
  });
}
