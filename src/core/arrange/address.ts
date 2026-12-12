// The part of the page's address after "runs": which run is open, and for a live view the stream a link gave.

export interface RunsAddress {
  /** A saved run's id, or "live". */
  run?: string;
  /** The stream address of a live view. */
  stream?: string;
}

/** `#runs`, `#runs/<run id>`, `#runs/live` or `#runs/live/<stream address>`. */
export function runsHash(run: string | null, stream?: string): string {
  if (!run) return "#runs";
  return `#runs/${encodeURIComponent(run)}${run === "live" && stream ? `/${encodeURIComponent(stream)}` : ""}`;
}

/** Reads what follows `#runs/`. A stream address may come unescaped: some programs do that when they open a link. */
export function parseRunsHash(rest: string): RunsAddress {
  const slash = rest.indexOf("/");
  const run = slash < 0 ? rest : rest.slice(0, slash);
  const stream = slash < 0 ? "" : rest.slice(slash + 1);
  try {
    return { run: run ? decodeURIComponent(run) : undefined, stream: run === "live" && stream ? decodeURIComponent(stream) : undefined };
  } catch {
    return {};
  }
}
