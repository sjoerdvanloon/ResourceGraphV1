// The site's server part: who gets a key for the online worker, and who does not.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp } from "../server/app.ts";
import { safeReturn } from "../server/auth.ts";
import { VIEW_KEY_NAME } from "../server/worker-keys.ts";

const SITE = "http://localhost:5291";
const WORKER = "https://arrange.example";
const DEV = { NODE_ENV: "development", SIGNIN_DEV: "on", ARRANGE_URL: `${WORKER}/` } as NodeJS.ProcessEnv;

function site(env: NodeJS.ProcessEnv = DEV, withDatabase = true) {
  const queries: { sql: string; values: unknown[] }[] = [];
  const query = async (sql: string, values: unknown[]) => {
    queries.push({ sql, values });
    return /^\s*insert/i.test(sql) ? [{ id: "6f1c1c5e-0000-4000-8000-000000000000", name: VIEW_KEY_NAME, scopes: ["arrange:read"], created_at: new Date() }] : [];
  };
  const app = createApp({ env, query: withDatabase ? query : undefined });
  const ask = (path: string, { method = "GET", cookie = "", origin = SITE, at = SITE, body }: { method?: string; cookie?: string; origin?: string; at?: string; body?: string } = {}) =>
    app(new Request(at + path, { method, body, headers: { cookie, ...(method === "POST" ? { origin } : {}) } }));
  return { ask, queries };
}

const signIn = async (ask: ReturnType<typeof site>["ask"]) => {
  const answer = await ask("/api/auth/dev", { method: "POST", body: new URLSearchParams({ return: "/#runs" }).toString() });
  assert.equal(answer.status, 303);
  assert.equal(answer.headers.get("location"), "/#runs");
  return answer.headers.getSetCookie()[0].split(";")[0];
};

test("server: signed out, nobody gets a key or learns the worker's address", async () => {
  const { ask, queries } = site();
  assert.deepEqual(await (await ask("/api/auth/me")).json(), { signIn: true, person: null, worker: null, feedback: null });
  assert.equal((await ask("/api/worker-key", { method: "POST" })).status, 401);
  assert.equal((await ask("/api/worker-key", { method: "POST", cookie: "signin-dev=made-up" })).status, 401);
  assert.equal(queries.length, 0);
});

test("server: signed in, the page gets a key that only reads and stops within the hour", async () => {
  const { ask, queries } = site();
  const cookie = await signIn(ask);
  assert.deepEqual(await (await ask("/api/auth/me", { cookie })).json(), { signIn: true, person: { name: "Developer" }, worker: WORKER, feedback: null });
  const answer = await ask("/api/worker-key", { method: "POST", cookie });
  assert.equal(answer.headers.get("cache-control"), "no-store");
  const { worker, key, expiresAt } = (await answer.json()) as { worker: string; key: string; expiresAt: string };
  assert.equal(worker, WORKER);
  assert.match(key, /^rgk_[A-Za-z0-9_-]{43}$/);
  const minutes = (Date.parse(expiresAt) - Date.now()) / 60_000;
  assert.ok(minutes > 59 && minutes <= 60, `${minutes} minutes`);
  // The database gets the hash, never the key.
  const values = JSON.stringify(queries);
  assert.ok(values.includes(createHash("sha256").update(key).digest("hex")));
  assert.ok(!values.includes(key));
  assert.ok(values.includes("arrange:read") && !values.includes("arrange:run") && !values.includes("arrange:destroy"));
});

test("server: another site cannot ask for a key or sign someone out", async () => {
  const { ask, queries } = site();
  const cookie = await signIn(ask);
  for (const path of ["/api/worker-key", "/api/auth/signout", "/api/auth/dev"]) assert.equal((await ask(path, { method: "POST", cookie, origin: "https://evil.example" })).status, 403, path);
  assert.equal((await ask("/api/worker-key", { cookie })).status, 405);
  assert.equal(queries.length, 0);
});

test("server: the developer sign-in works on this computer only, never where the site is hosted", async () => {
  const { ask } = site();
  const cookie = await signIn(ask);
  const elsewhere = { at: "https://resourcegraph.example", origin: "https://resourcegraph.example" };
  assert.equal((await ask("/api/auth/dev", { method: "POST", ...elsewhere })).status, 404);
  assert.equal((await ask("/api/worker-key", { method: "POST", cookie, ...elsewhere })).status, 401);
  const hosted = site({ ...DEV, VERCEL: "1" });
  assert.equal((await hosted.ask("/api/auth/dev", { method: "POST" })).status, 404);
  assert.equal((await hosted.ask("/api/worker-key", { method: "POST", cookie })).status, 401);
});

test("server: without its settings the site says so, and offers no sign-in", async () => {
  for (const { ask } of [site({} as NodeJS.ProcessEnv), site(DEV, false), site({ ...DEV, ARRANGE_URL: "" })]) {
    assert.equal(((await (await ask("/api/auth/me")).json()) as { signIn: boolean }).signIn, false);
    assert.equal((await ask("/api/health")).status, 503);
  }
  const page = await site({} as NodeJS.ProcessEnv).ask("/api/auth/signin");
  assert.equal(page.status, 503);
  assert.match(await page.text(), /SIGNIN_ISSUER/);
  assert.equal((await site().ask("/api/health")).status, 200);
  assert.equal((await site().ask("/api/else")).status, 404);
});

test("server: signing in only goes back to a page of this site", () => {
  assert.equal(safeReturn("/#runs/live/https%3A%2F%2Farrange.example"), "/#runs/live/https%3A%2F%2Farrange.example");
  for (const bad of [null, "", "//evil.example", "/\\evil.example", "/\t/evil.example", "https://evil.example", "/a\r\nset-cookie: x"]) assert.equal(safeReturn(bad), "/", String(bad));
});
