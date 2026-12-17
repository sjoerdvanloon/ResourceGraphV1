// The shared modules of the site's server part, wired in one place, as in LibraryTrackerV1's src/modules.ts:
// ErrorLog (reports this function's failures), FeedbackKit (the dialog's token), HealthKit (the checks on /admin) and
// BlueprintKit (the building blocks on /admin, and the committed blueprint.json). Each is off until its settings are
// there, and says so on /admin. Settings are read by name only, never shown.
import { active, block, built, collectBlueprint, fromHealth, live, mode, settings, tested, wired, type Blueprint } from "@sjoerdvanloon/blueprintkit";
import { describeErrorLog } from "@sjoerdvanloon/errorlog/blueprint";
import { errorLogCheck } from "@sjoerdvanloon/errorlog/health";
import { hostCapture } from "@sjoerdvanloon/errorlog/host";
import { runHealthChecks, type HealthCheck, type HealthSnapshot } from "@sjoerdvanloon/healthkit";
import { databaseCheck } from "@sjoerdvanloon/healthkit/checks";
import type { CentralSignIn } from "@sjoerdvanloon/signinkit/central";
import { describeSignIn } from "@sjoerdvanloon/signinkit/blueprint";
import { centralSignInCheck, signInCheck } from "@sjoerdvanloon/signinkit/health";
import { describeFeedback } from "feedback-kit/blueprint";
import { createFeedbackClient, feedbackSettings } from "feedback-kit/client";
import { feedbackKitCheck } from "feedback-kit/health/check";
import packageFile from "../package.json" with { type: "json" };
import type { Person } from "./auth.ts";
import type { Query } from "./worker-keys.ts";

export const APP_NAME = "Resource Graph";
export const VERSION: string = packageFile.version;

/** Every route the function answers, as templates: ErrorLog reports only these, anything else as /other. After a change here, register the policy again (npm run errorlog:policy). */
export const ROUTES = [
  "/admin",
  "/api/health", "/api/worker-key", "/api/feedback-token",
  "/api/auth/me", "/api/auth/signin", "/api/auth/dev", "/api/auth/signout", "/api/auth/central", "/api/auth/central/return", "/api/auth/central/renew",
  "/api/admin/menu", "/api/admin/system/health", "/api/admin/system/blueprint", "/api/admin/api-keys", "/api/admin/api-keys/{id}",
  "/api/admin/feedback", "/api/admin/feedback/{id}", "/api/admin/feedback/{id}/screenshot", "/api/admin/errors", "/api/admin/errors/test",
];

export const createErrors = (env: NodeJS.ProcessEnv) => hostCapture({ routes: ROUTES, release: `resourcegraph-${VERSION}`, env });
export type Errors = ReturnType<typeof createErrors>;

/** FeedbackKit's person, as the dialog and the inbox both name them. */
export const feedbackPerson = (person: Person) => ({ id: person.email, name: person.name, email: person.email });

/** GET /api/feedback-token: a short-lived FeedbackKit token for the signed-in person. */
export async function feedbackToken(request: Request, person: Person, env: NodeJS.ProcessEnv): Promise<Response> {
  const config = feedbackSettings(env);
  if (!config) return Response.json({ error: "FEEDBACK_OFF" }, { status: 404 });
  return createFeedbackClient(config).tokenRoute(() => feedbackPerson(person))(request);
}

export interface SystemContext {
  env: NodeJS.ProcessEnv;
  query: Query | undefined;
  /** The online worker's origin. */
  worker: string | null;
  devSignIn: boolean;
  central: CentralSignIn | null;
  /** Some of the central sign-in's settings are there, not all. */
  partial: boolean;
  errors: Errors;
}

/** Does the online worker answer? On Render's free plan it sleeps after 15 quiet minutes, and that is no fault. */
export function workerCheck(): HealthCheck<SystemContext> {
  return {
    id: "worker",
    label: "Online worker (C#, Render)",
    required: false,
    failureMessage: "The online worker does not answer.",
    failureAction: "It sleeps after 15 quiet minutes and needs about a minute to wake: check again. Still nothing: look at resourcegraph-worker in Render.",
    async check(context, signal) {
      const capabilities = ["the worker answers and reaches its database"];
      const notTested = ["making or deleting anything"];
      if (!context.worker) return { status: "not_configured", message: "ARRANGE_URL is not set.", action: "Set ARRANGE_URL to the online worker's address.", capabilities, notTested };
      const answer = await fetch(`${context.worker}/api/health`, { signal });
      if (answer.ok) return { status: "healthy", message: "Awake and ready.", capabilities, notTested };
      return { status: "unhealthy", message: `The online worker answered with ${answer.status}.`, action: "503: it cannot reach its database (Neon). Otherwise look at resourcegraph-worker in Render.", capabilities, notTested };
    },
  };
}

export function systemHealth(context: SystemContext): Promise<HealthSnapshot> {
  const checks = [
    databaseCheck<SystemContext>({
      label: "Database (keys)",
      probe: async (c) => {
        if (!c.query) throw new Error("ARRANGE_SITE_DATABASE_URL is not set");
        await c.query("select count(*) from arrange.app_keys", []);
      },
    }),
    workerCheck(),
    centralSignInCheck({ central: context.central, partial: context.partial, label: "Central sign-in" }) as HealthCheck<SystemContext>,
    signInCheck({ dev: context.devSignIn, env: context.env, label: "Developer sign-in (locally)" }) as HealthCheck<SystemContext>,
    errorLogCheck<SystemContext>({ connection: (c) => c.errors.connection(), label: "ErrorLog" }) as HealthCheck<SystemContext>,
    feedbackKitCheck<SystemContext>({
      connection: (c) => {
        const config = feedbackSettings(c.env);
        return { serviceUrl: config?.serviceUrl, token: config?.secretKey };
      },
      // Reads one item, so a key the service refuses shows as unhealthy.
      readUrl: "feedback?status=open&limit=1&offset=0",
      label: "FeedbackKit",
    }) as HealthCheck<SystemContext>,
  ];
  return runHealthChecks(checks, context, { app: APP_NAME, version: VERSION, timeoutMs: 8000 });
}

/** What the site is built from. Without a context: what the code can do, for the committed blueprint.json. */
export function appBlueprint(context?: SystemContext): Promise<Blueprint> {
  const env = context?.env ?? {};
  const shown = context ? env : undefined;
  const hosted = Boolean(env.VERCEL);
  const commit = /^[0-9a-f]{7,40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? "") ? env.VERCEL_GIT_COMMIT_SHA! : null;
  return collectBlueprint({
    app: APP_NAME,
    environment: !context ? "source" : hosted ? "production" : "local",
    release: { version: VERSION, commit, builtAt: null, platform: "vercel" },
    scope: context ? "runtime" : "static",
    blocks: [
      block({ id: "hosting", kind: "hosting", label: "Site", importance: "core", modes: [
        mode({ id: "vercel", label: "Vercel (fra1): static pages and one function, deployed on every push to main", provider: "vercel", role: active(hosted), steps: [built(), wired(), tested("local", { ref: "tests/server.test.ts" }), live(hosted)] }),
        mode({ id: "local", label: "Locally: npm run dev", provider: "node", role: active(!hosted, "fallback"), steps: [built(), wired(), tested("local"), live()] }),
      ] }),
      block({ id: "worker", kind: "jobs", label: "Worker that arranges and destroys (C#)", importance: "core", healthChecks: ["worker"], modes: [
        mode({ id: "render", label: "Online: Render (Frankfurt), in a container, for callers with a key", provider: "render", role: active(hosted && env.ARRANGE_URL), steps: [built(), wired(), tested("local", { ref: "dotnet/tests" }), settings(env, ["ARRANGE_URL"]), fromHealth("worker")] }),
        mode({ id: "local", label: "Locally: npm run worker, for this computer only", provider: "dotnet", role: active(!hosted, "fallback"), steps: [built(), wired(), tested("local", { ref: "dotnet/tests" }), live()] }),
      ] }),
      block({ id: "database", kind: "database", label: "Runs and keys", importance: "core", healthChecks: ["database"], modes: [
        mode({ id: "neon", label: "Neon (resourcegraph); the site's role only manages keys", provider: "neon", role: active(hosted && env.ARRANGE_SITE_DATABASE_URL), steps: [built(), wired(), tested("local", { ref: "dotnet/tests" }), settings(env, ["ARRANGE_SITE_DATABASE_URL"]), fromHealth("database")] }),
        mode({ id: "docker", label: "Locally: PostgreSQL in Docker (compose.yaml)", provider: "postgres", role: active(!hosted, "fallback"), steps: [built(), wired(), tested("local", { ref: "dotnet/tests" }), live()] }),
      ] }),
      block({ id: "keys", kind: "custom", label: "Keys for the online worker", healthChecks: ["database"], modes: [
        mode({ id: "appkeys", label: "AppKeys: made on /admin/api-keys, checked by the worker", provider: "appkeys", role: "active", steps: [built("@sjoerdvanloon/appkeys@0.5.0"), wired(), tested("local", { ref: "tests/admin.test.ts" })] }),
      ] }),
      () => describeSignIn({ options: { dev: context?.devSignIn ?? false, central: context?.central ?? null, googleClientId: undefined, chatgpt: false, allowedEmails: undefined, session: undefined }, env: shown, label: "Sign-in", importance: "core", wired: ["central", "dev"], healthIds: { central: "signin-central", dev: "signin" }, unsupported: { chatgpt: "The site does not run on ChatGPT Sites", google: "Online the central sign-in replaces Google directly" } }),
      () => describeErrorLog({ capture: context ? (context.errors.capture() ?? null) : undefined, env: shown, wired: ["central"], healthIds: "errorlog" }),
      () => describeFeedback({ active: feedbackSettings(env) ? "central" : null, env: shown, wired: ["central"], healthIds: "feedback" }),
      block({ id: "health", kind: "health", label: "Health", modes: [
        mode({ id: "healthkit", label: "HealthKit on /admin", provider: "healthkit", role: "active", steps: [built("@sjoerdvanloon/healthkit@0.7.0"), wired(), tested("local", { ref: "tests/admin.test.ts" }), live()] }),
      ] }),
    ],
    ...(context ? { health: () => systemHealth(context) } : {}),
  });
}
