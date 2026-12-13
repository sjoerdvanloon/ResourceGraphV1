// The sign-in, on SignInKit. Online: the central sign-in (auth.sjoerdvanloon.nl), and ALLOWED_EMAILS decides who gets
// in. Locally: the developer mode (SIGNIN_DEV=on), which SignInKit refuses on every hosting platform and which counts
// here only on this computer's own address. Routes, all under /api/auth/:
//   signin?return=/path                      to the central sign-in, or the developer button
//   dev                                      POST: signs the developer in
//   central, central/return, central/renew   the central sign-in's own
//   signout                                  POST: ends the session here
import { centralSettings, centralSignIn, type CentralSignIn } from "@sjoerdvanloon/signinkit/central";
import { cookieValue, DEV_COOKIE, devSignInEnabled, devToken, devTokenEmail, sameOrigin } from "@sjoerdvanloon/signinkit/server";

export interface Person {
  email: string;
  name: string;
}

export interface Auth {
  /** Whether anyone can sign in here, and if not, the settings that are missing. */
  readonly on: boolean;
  readonly missing: string[];
  /** For the admin's System page: the central sign-in or null, whether it is half set up, and the developer mode. */
  readonly status: { central: CentralSignIn | null; partial: boolean; dev: boolean };
  /** Who sent this request, or null; and the cookies that renew the session. */
  person(request: Request): Promise<{ person: Person | null; cookies: string[] }>;
  /** Answers the routes above; null for another path. */
  handle(request: Request): Promise<Response | null>;
}

const PATHS = { start: "/api/auth/central", callback: "/api/auth/central/return", renew: "/api/auth/central/renew", signOut: "/api/auth/signout" };
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** A page of this site to go back to; anything else becomes the home page. */
export function safeReturn(value: string | null): string {
  // Browsers read a backslash as a slash, so "/\host" would leave this site as "//host" does.
  return value && /^\/(?![/\\])/.test(value) && !/[\\\p{Cc}]/u.test(value) ? value : "/";
}

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (status: number, title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title} · Resource Graph</title><style>:root{color-scheme:light dark}body{font:1rem/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}button{font:inherit;min-height:44px;padding:0 1rem}</style></head><body><main><h1>${title}</h1>${body}<p><a href="/">Back to Resource Graph</a></p></main></body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } },
  );
const to = (location: string, status: number, cookies: string[] = []) => {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status, headers });
};

export function createAuth(env: NodeJS.ProcessEnv): Auth {
  const dev = devSignInEnabled(env);
  const { options, missing, partial } = centralSettings(env);
  const central = options && !missing.length ? centralSignIn({ ...options, paths: PATHS }) : null;
  const devHere = (url: URL) => dev && LOCAL.has(url.hostname);

  return {
    on: dev || central !== null,
    missing: dev ? [] : missing,
    status: { central, partial, dev },

    async person(request) {
      if (devHere(new URL(request.url))) {
        const email = devTokenEmail(cookieValue(request.headers.get("cookie") ?? "", DEV_COOKIE));
        if (email) return { person: { email, name: "Developer" }, cookies: [] };
      }
      if (!central) return { person: null, cookies: [] };
      const { person, cookies } = await central.read(request);
      return { person: person && { email: person.email.toLowerCase(), name: person.name ?? person.email }, cookies };
    },

    async handle(request) {
      const url = new URL(request.url);
      if (url.pathname === "/api/auth/signin") {
        const back = safeReturn(url.searchParams.get("return"));
        if (devHere(url))
          return page(200, "Sign in", `<p>Developer mode, on this computer only.</p><form method="post" action="/api/auth/dev"><input type="hidden" name="return" value="${escape(back)}"><button type="submit">Sign in as developer</button></form>`);
        if (central) return to(central.signInPath(back), 302);
        return page(503, "Signing in is not set up here", `<p>Missing settings: ${escape(missing.join(", "))}.</p>`);
      }
      if (url.pathname === "/api/auth/dev" || url.pathname === "/api/auth/signout") {
        const signIn = url.pathname === "/api/auth/dev";
        if (request.method !== "POST" || (signIn && !devHere(url))) return new Response(null, { status: 404 });
        if (!sameOrigin(request)) return new Response(null, { status: 403 });
        const cookie = `${DEV_COOKIE}=${signIn ? encodeURIComponent(devToken()) : ""}; Path=/; HttpOnly; SameSite=Strict${signIn ? "" : "; Max-Age=0"}`;
        if (signIn) return to(safeReturn(new URLSearchParams(await request.text()).get("return")), 303, [cookie]);
        if (!central) return to("/", 303, [cookie]);
        const ended = await central.signOut(request);
        const answer = new Response(ended.body, ended);
        answer.headers.append("set-cookie", cookie);
        return answer;
      }
      return central && url.pathname.startsWith(PATHS.start) ? await central.route(request) : null;
    },
  };
}
