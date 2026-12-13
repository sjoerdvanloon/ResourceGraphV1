// The keys to the online worker, on AppKeys. The worker checks every key against its own table (arrange.app_keys, in
// AppKeys' format); the site adds and changes rows there. Two kinds: the ones people make on /admin/api-keys for the
// systems that send graphs, and the one a signed-in person's browser reads with, which may only read, for an hour.
import { createAppKeys, type CredentialStore } from "@sjoerdvanloon/appkeys";
import { createAppKeysHost, hostStoreColumns } from "@sjoerdvanloon/appkeys/host";
import { postgresCredentialStore } from "@sjoerdvanloon/appkeys/postgres";
import type { Person } from "./auth.ts";

export type Query = (sql: string, values: unknown[]) => Promise<unknown[]>;

/** The name of the browser's keys, so they can be told from the ones people make. */
export const VIEW_KEY_NAME = "Viewing on the site";
export const VIEW_KEY_MINUTES = 60;
const VIEW_KEY_RIGHT = "arrange:read";

const tableStore = (query: Query): CredentialStore => postgresCredentialStore({ query, table: "arrange.app_keys", columns: hostStoreColumns(), owner: { createdBy: "created_by" } });
const appKeys = (store: CredentialStore) => createAppKeys({ store, format: { prefix: "rgk_" }, scopes: [VIEW_KEY_RIGHT, "arrange:run", "arrange:destroy"], requireScopes: true, requireExpiry: true });

export async function makeViewKey(query: Query, email: string, now = Date.now()): Promise<{ key: string; expiresAt: string }> {
  // Every visit adds one, so the old ones go when a new one is made.
  await query("delete from arrange.app_keys where name = $1 and expires_at < now()", [VIEW_KEY_NAME]);
  const expiresAt = new Date(now + VIEW_KEY_MINUTES * 60_000).toISOString();
  const { key } = await appKeys(tableStore(query)).create({ name: VIEW_KEY_NAME, scopes: [VIEW_KEY_RIGHT], expiresAt, owner: { createdBy: email } });
  return { key, expiresAt };
}

/** The keys on /admin/api-keys. The browser's own are left out of the list: there is one per visit. */
export function keysHost(query: Query) {
  const store = tableStore(query);
  const list: CredentialStore["list"] = async (options) =>
    // Only those that just read: a key with another right is always shown, whatever its name.
    (await store.list(options)).filter((k) => !(k.name === VIEW_KEY_NAME && k.scopes?.join() === VIEW_KEY_RIGHT));
  return createAppKeysHost<Person>(appKeys({ ...store, list }), {
    owner: (person) => ({ createdBy: person.email }),
    // One line in the function's log: the id, never the key or an address.
    onChange: ({ action, credential }) => console.log(`key ${action}: ${credential.id}`),
  });
}
