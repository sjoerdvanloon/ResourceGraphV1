// The admin side: who gets in, which keys it shows and makes, and what it says about modules that are not set up.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { createErrors, ROUTES } from "../server/modules.ts";
import { keysHost, VIEW_KEY_NAME } from "../server/worker-keys.ts";
import { exportedFiles, workerRoutes } from "../scripts/blueprint-export.ts";

const SITE = "http://localhost:5291";
const ENV = { NODE_ENV: "development", SIGNIN_DEV: "on", ARRANGE_URL: "https://arrange.example" } as NodeJS.ProcessEnv;
const PERSON = { email: "someone@example.com", name: "Someone" };
const row = (name: string, scopes: string[], n: number) => ({ id: `6f1c1c5e-0000-4000-8000-00000000000${n}`, name, scopes, prefix: "rgk_abc", createdAt: new Date(), expiresAt: new Date(Date.now() + 1e7), usageCount: "0" });

function site(env = ENV) {
  const queries: { sql: string; values: unknown[] }[] = [];
  const query = async (sql: string, values: unknown[]) => {
    queries.push({ sql, values });
    if (/^\s*insert/i.test(sql)) return [row("Nightly tests", ["arrange:run"], 9)];
    return /^\s*select.*arrange/i.test(sql) ? [row("Nightly tests", ["arrange:run"], 1), row(VIEW_KEY_NAME, ["arrange:read"], 2), row(VIEW_KEY_NAME, ["arrange:read", "arrange:destroy"], 3)] : [];
  };
  const app = createApp({ env, query });
  const ask = (path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) =>
    app(new Request(SITE + path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", ...(method === "GET" ? {} : { origin: SITE }), ...headers } }));
  return { ask, queries };
}

const signIn = async (ask: ReturnType<typeof site>["ask"]) => (await ask("/api/auth/dev", { method: "POST" })).headers.getSetCookie()[0].split(";")[0];

test("admin: nothing without a sign-in, with a key instead of one, or from another site", async () => {
  const { ask, queries } = site();
  const cookie = await signIn(ask);
  for (const path of ["/api/admin/menu", "/api/admin/system/health", "/api/admin/api-keys", "/api/admin/errors"]) {
    assert.equal((await ask(path)).status, 401, path);
    assert.equal((await ask(path, { headers: { cookie, authorization: "Bearer rgk_made-up" } })).status, 403, path);
  }
  const body = { name: "Mine", scopes: ["arrange:run"], expiresAt: new Date(Date.now() + 1e7).toISOString() };
  assert.equal((await ask("/api/admin/api-keys", { method: "POST", body })).status, 401);
  assert.equal((await ask("/api/admin/api-keys", { method: "POST", body, headers: { cookie, origin: "https://evil.example" } })).status, 403);
  assert.equal(queries.length, 0);
});

test("admin: the menu has Keys, System and Errors; Feedback only when it is set up", async () => {
  const ids = async (env?: NodeJS.ProcessEnv) => {
    const { ask } = site(env);
    const menu = JSON.stringify(await (await ask("/api/admin/menu", { headers: { cookie: await signIn(ask) } })).json());
    return ["/admin/api-keys", "/admin/feedback", "/admin/errors"].filter((href) => menu.includes(`"${href}"`));
  };
  assert.deepEqual(await ids(), ["/admin/api-keys", "/admin/errors"]);
  assert.deepEqual(await ids({ ...ENV, FEEDBACK_SERVICE_URL: "https://feedback.example/api/v1", FEEDBACK_SECRET_KEY: "sk_abc" }), ["/admin/api-keys", "/admin/feedback", "/admin/errors"]);
});

test("admin: the list leaves out the browser's own keys, but never one with another right", async () => {
  const { ask } = site();
  const answer = await ask("/api/admin/api-keys", { headers: { cookie: await signIn(ask) } });
  const listed = (await answer.json()) as { id: string }[];
  assert.deepEqual(listed.map((k) => k.id.at(-1)), ["1", "3"]);
});

test("admin: a new key is shown once, and needs rights the worker knows and an end", async () => {
  const { ask, queries } = site();
  const cookie = await signIn(ask);
  const expiresAt = new Date(Date.now() + 1e7).toISOString();
  const make = (body: object) => ask("/api/admin/api-keys", { method: "POST", headers: { cookie }, body });
  for (const bad of [{ name: "A", scopes: ["arrange:everything"], expiresAt }, { name: "A", scopes: [], expiresAt }, { name: "A", scopes: ["arrange:run"] }]) assert.equal((await make(bad)).status, 400, JSON.stringify(bad));
  assert.equal(queries.length, 0);
  const answer = await make({ name: "Nightly tests", scopes: ["arrange:run"], expiresAt });
  assert.equal(answer.status, 201);
  const { key } = (await answer.json()) as { key: string };
  assert.match(key, /^rgk_[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(queries).includes(key), "the database gets the hash only");
  assert.ok(JSON.stringify(queries).includes("dev@localhost"), "and who made it");
});

test("admin: System says what is not set up, and shows no setting's value", async () => {
  const { ask } = site({ ...ENV, ARRANGE_URL: "", ARRANGE_SITE_DATABASE_URL: "postgres://made-up:secret@db.example/x" });
  const text = await (await ask("/api/admin/system/health", { headers: { cookie: await signIn(ask) } })).text();
  const status = Object.fromEntries((JSON.parse(text) as { checks: { id: string; status: string }[] }).checks.map((c) => [c.id, c.status]));
  assert.equal(status.database, "healthy");
  assert.equal(status.worker, "not_configured");
  assert.equal(status.errorlog, "not_configured");
  assert.equal(status.feedback, "not_configured");
  assert.ok(!text.includes("secret@"));
});

test("errors: every route the function answers is in the policy, and no path goes out as it is", () => {
  const errors = createErrors({} as NodeJS.ProcessEnv);
  assert.equal(errors.enabled(), false);
  for (const route of ROUTES) assert.equal(errors.matchRoute(route.replace("{id}", "6f1c1c5e-0000-4000-8000-000000000001")), route);
  assert.equal(errors.matchRoute("/api/something/private"), "/other");
});

test("blueprint.json and interfaces.json are what npm run blueprint:export writes", async () => {
  for (const [name, text] of await exportedFiles())
    assert.equal(readFileSync(new URL(`../${name}`, import.meta.url), "utf8").replaceAll("\r\n", "\n"), text, name);
});

test("interfaces.json: the worker's routes come from its C# source, once per path", () => {
  const source = 'var group = app.MapGroup("/api/arrange");\ngroup.MapPost("", x);\ngroup.MapGet("", y);\ngroup.MapGet("{id}/events", z);';
  assert.deepEqual(workerRoutes(source), ["/api/arrange", "/api/arrange/{id}/events"]);
  assert.throws(() => workerRoutes("app.MapControllers();"), /No routes found/);
});

test("admin: revoking a key logs its id only", async (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => void lines.push(line));
  const host = keysHost(async () => [row("Nightly tests", ["arrange:run"], 1)]);
  const id = "6f1c1c5e-0000-4000-8000-000000000001";
  assert.equal((await host.admin(new Request(`${SITE}/api/admin/api-keys/${id}`, { method: "DELETE" }), [id], PERSON)).status, 200);
  assert.deepEqual(lines, [`key revoked: ${id}`]);
});
