// The admin side on AdminKit: the API under /api/admin behind one guard, and a section per kit, each the kit's own:
//   /admin            System: HealthKit's checks and BlueprintKit's building blocks
//   /admin/api-keys   Keys: for the systems that send graphs to the online worker (AppKeys)
//   /admin/feedback   Feedback on this app, while FeedbackKit is set up
//   /admin/errors     Errors of this function at ErrorLog, and a test error
// The page itself (admin.html, src/admin.ts) is static and holds no data. Everyone who may sign in is an administrator.
import { createAdmin } from "@sjoerdvanloon/adminkit";
import { apiKeysAdminSection } from "@sjoerdvanloon/appkeys/admin";
import { systemAdminSection } from "@sjoerdvanloon/blueprintkit/admin";
import { errorsAdminSection } from "@sjoerdvanloon/errorlog/admin";
import { feedbackAdminSection } from "feedback-kit/admin";
import { feedbackSettings } from "feedback-kit/client";
import type { Auth, Person } from "./auth.ts";
import { appBlueprint, feedbackPerson, systemHealth, type SystemContext } from "./modules.ts";
import { keysHost } from "./worker-keys.ts";

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export function createSiteAdmin(auth: Auth, context: SystemContext) {
  const { env, errors, query } = context;
  const feedback = feedbackSettings(env);
  const sections = [
    systemAdminSection({ readHealth: () => systemHealth(context), readBlueprint: () => appBlueprint(context) }),
    ...(query
      ? [
          apiKeysAdminSection<Person, Person>({
            host: keysHost(query),
            actor: (person) => person,
            label: "Keys",
            group: "app",
            scopes: [
              { value: "arrange:run", label: "Arrange: send a graph and collect its passwords" },
              { value: "arrange:read", label: "Read: see every run and follow it live" },
              { value: "arrange:destroy", label: "Destroy: delete what a run made" },
            ],
            expiry: "required",
            expiryDays: 90,
            envName: "ARRANGE_KEY",
          }),
        ]
      : []),
    ...(feedback ? [feedbackAdminSection<Person>({ serviceUrl: feedback.serviceUrl, secretKey: feedback.secretKey, actor: feedbackPerson })] : []),
    errorsAdminSection({ capture: errors, testRoute: "/admin" }),
  ];
  return createAdmin<Person>({
    basePath: "/admin",
    apiBase: "/api/admin",
    title: "Admin",
    locale: "en",
    async guard(request) {
      // A key opens the worker, never this.
      if (request.headers.has("authorization")) return refuse(403, "ADMIN_SESSION_REQUIRED");
      const { person } = await auth.person(request);
      return person ? { user: person } : refuse(401, "SIGN_IN_REQUIRED");
    },
    // The page's header already names the person and has the sign-out button.
    userLabel: () => null,
    onError: (error, where) => {
      console.error(`admin: ${where} failed`);
      void errors.reportFailure("/admin", { error });
    },
    sections: sections as Parameters<typeof createAdmin<Person>>[0]["sections"],
  });
}
