// The keys with which a signed-in person's browser reads the online worker. The worker checks every key against its own
// table (arrange.app_keys, AppKeys' format), so the site adds a row there: it may only read, and stops after an hour.
import { createAppKeys } from "@sjoerdvanloon/appkeys";
import { hostStoreColumns } from "@sjoerdvanloon/appkeys/host";
import { postgresCredentialStore } from "@sjoerdvanloon/appkeys/postgres";

export type Query = (sql: string, values: unknown[]) => Promise<unknown[]>;

/** The name of these keys in the list, so they can be told from the ones people make. */
export const VIEW_KEY_NAME = "Viewing on the site";
export const VIEW_KEY_MINUTES = 60;

export async function makeViewKey(query: Query, email: string, now = Date.now()): Promise<{ key: string; expiresAt: string }> {
  const keys = createAppKeys({
    store: postgresCredentialStore({ query, table: "arrange.app_keys", columns: hostStoreColumns(), owner: { createdBy: "created_by" } }),
    format: { prefix: "rgk_" },
    scopes: ["arrange:read", "arrange:run", "arrange:destroy"],
    requireScopes: true,
    requireExpiry: true,
  });
  // Every visit adds one, so the old ones go when a new one is made.
  await query("delete from arrange.app_keys where name = $1 and expires_at < now()", [VIEW_KEY_NAME]);
  const expiresAt = new Date(now + VIEW_KEY_MINUTES * 60_000).toISOString();
  const { key } = await keys.create({ name: VIEW_KEY_NAME, scopes: ["arrange:read"], expiresAt, owner: { createdBy: email.toLowerCase() } });
  return { key, expiresAt };
}
