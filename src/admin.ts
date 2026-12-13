// The admin pages (/admin, /admin/<section>): AdminKit's <admin-shell> reads its menu from /api/admin/menu and shows the
// current section's element, each a kit's own (server/admin.ts) and loaded only when it is shown.
import "./style.css";
import "@sjoerdvanloon/ui";
import "@sjoerdvanloon/adminkit/element";
import { themeStyles } from "@sjoerdvanloon/ui/themes";
import { byId, el } from "./ui/dom.ts";
import { Session, showAccount, signInAddress } from "./ui/session.ts";

const style = document.createElement("style");
style.textContent = themeStyles;
document.head.append(style);
document.body.dataset.sjMode = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";

type Shell = HTMLElement & { loaders: Record<string, () => Promise<unknown>> };

const session = new Session();
void showAccount(byId("account"), session);
await session.ready;

if (session.name !== null) {
  const shell = document.createElement("admin-shell") as Shell;
  shell.setAttribute("menu-endpoint", "/api/admin/menu");
  shell.setAttribute("orientation", "horizontal");
  shell.setAttribute("mount", "");
  shell.loaders = {
    "system-page": () => Promise.all([import("@sjoerdvanloon/healthkit/elements"), import("@sjoerdvanloon/blueprintkit/system")]),
    "appkeys-credentials": () => import("@sjoerdvanloon/appkeys/element"),
    "feedback-inbox": () => import("feedback-kit/elements"),
    "errorlog-admin": () => import("@sjoerdvanloon/errorlog/admin/element"),
  };
  shell.addEventListener("admin-mount", (event) => {
    const { element } = (event as CustomEvent<{ element: HTMLElement & { messages?: object } }>).detail;
    if (element.localName === "appkeys-credentials")
      element.messages = { heading: "Keys for the online worker", empty: "No keys yet. A system that sends graphs to the online worker needs one.", create: "Create key", creating: "Creating key…" };
  });
  byId("admin").append(shell);
} else if (session.signIn) {
  location.replace(signInAddress());
} else {
  byId("admin").append(el("p", { text: "Signing in is not set up here, so there is nothing to manage." }));
}
