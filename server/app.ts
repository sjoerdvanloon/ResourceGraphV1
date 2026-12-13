// The site's small server part: one function on Vercel (server/vercel.ts), and the same code inside `npm run dev`
// (vite.config.ts). The site itself stays static and public; only the online worker's runs need a sign-in.
//   GET  /api/auth/me      who is signed in, and the online worker's address for them
//   *    /api/auth/*       the sign-in (server/auth.ts)
//   POST /api/worker-key   a key for the signed-in person's browser that reads the online worker for an hour
//   GET  /api/health       public, without detail; asks no database, so that can sleep
import type { IncomingMessage, ServerResponse } from "node:http";
import { sameOrigin } from "@sjoerdvanloon/signinkit/server";
import { createAuth } from "./auth.ts";
import { sendResponse, toRequest } from "./http.ts";
import { makeViewKey, type Query } from "./worker-keys.ts";

export interface AppOptions {
  env?: NodeJS.ProcessEnv;
  /** Runs SQL as the site's own role; the tests hand in another. */
  query?: Query;
}

const json = (status: number, body: unknown, cookies: string[] = []) => {
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(JSON.stringify(body), { status, headers });
};

/** The online worker's origin, or null when the setting is empty or not an address. */
function workerOrigin(env: NodeJS.ProcessEnv): string | null {
  const url = URL.parse((env.ARRANGE_URL ?? "").trim());
  return url && /^https?:$/.test(url.protocol) ? url.origin : null;
}

export function createApp({ env = process.env, query }: AppOptions = {}): (request: Request) => Promise<Response> {
  const auth = createAuth(env);
  const worker = workerOrigin(env);
  // Without all three there is nothing to sign in for.
  const ready = auth.on && worker !== null && query !== undefined;

  return async function handle(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/health") return json(ready ? 200 : 503, { service: "resourcegraph", ready, status: ready ? "ready" : "not configured" });
    if (pathname === "/api/auth/me") {
      const { person, cookies } = await auth.person(request);
      return json(200, { signIn: ready, person: person && { name: person.name }, worker: person && ready ? worker : null }, cookies);
    }
    if (pathname === "/api/worker-key") {
      if (request.method !== "POST") return json(405, { error: "POST only" });
      if (!sameOrigin(request)) return json(403, { error: "another origin" });
      const { person, cookies } = await auth.person(request);
      if (!person) return json(401, { error: "not signed in" }, cookies);
      if (!ready) return json(503, { error: "not configured" }, cookies);
      return json(200, { worker, ...(await makeViewKey(query, person.email)) }, cookies);
    }
    return (pathname.startsWith("/api/auth/") ? await auth.handle(request) : null) ?? json(404, { error: "not found" });
  };
}

/** The same for Node's http. An error's text stays in the log: it can name the database. */
export function nodeHandler(options: AppOptions = {}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const env = options.env ?? process.env;
  const handle = createApp(options);
  return async (req, res) => {
    try {
      await sendResponse(res, await handle(await toRequest(req, env.APP_ORIGIN?.trim() || undefined)));
    } catch (error) {
      console.error("request failed:", (req.url ?? "").split("?")[0], error instanceof Error ? error.message : "unknown error");
      if (!res.headersSent) await sendResponse(res, json(500, { error: "something went wrong" }));
    }
  };
}
