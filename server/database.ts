// The site's connection to the worker's database: the role arrange_site, which only manages keys.
import pg from "pg";
import type { Query } from "./worker-keys.ts";

/** Undefined without an address. Connects at the first query, and lets go soon, so the database can sleep. */
export function connect(address: string | undefined): Query | undefined {
  if (!address?.trim()) return undefined;
  const pool = new pg.Pool({ connectionString: address.trim(), max: 2, idleTimeoutMillis: 5_000, connectionTimeoutMillis: 10_000 });
  // A connection that the database drops while it is idle: the next query makes a new one.
  pool.on("error", (error) => console.error("database connection lost:", error.message));
  return async (sql, values) => (await pool.query(sql, values)).rows;
}
