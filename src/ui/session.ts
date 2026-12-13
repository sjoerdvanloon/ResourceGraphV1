// Who is signed in, and the key with which this page reads the online worker. The key stays in this page's memory: it is
// never stored, never in an address, and only sent to the worker it is for.
import { el } from "./dom.ts";

interface ViewKey {
  key: string;
  expiresAt: number;
}

export class Session {
  /** People can sign in here. False where the site runs without its server part or without the settings. */
  signIn = false;
  name: string | null = null;
  /** The online worker's origin, once signed in. */
  worker: string | null = null;
  /** FeedbackKit's address, for someone signed in where it is set up. */
  feedback: string | null = null;
  /** Settles when the above is known; never fails. */
  readonly ready: Promise<void>;
  #key: Promise<ViewKey> | null = null;

  constructor() {
    this.ready = this.#load();
  }

  async #load(): Promise<void> {
    try {
      const answer = await fetch("/api/auth/me", { signal: AbortSignal.timeout(10_000) });
      const me = answer.ok ? ((await answer.json()) as { signIn?: unknown; person?: { name?: unknown } | null; worker?: unknown; feedback?: unknown }) : {};
      this.signIn = me.signIn === true;
      this.name = typeof me.person?.name === "string" ? me.person.name : null;
      this.worker = this.name !== null && typeof me.worker === "string" ? me.worker : null;
      this.feedback = this.name !== null && typeof me.feedback === "string" ? me.feedback : null;
    } catch {
      // Without an answer the site works as it does for someone who is not signed in.
    }
  }

  /** Whether an address is the online worker's, which only answers with a key. */
  needsKey(address: string): boolean {
    return this.worker !== null && URL.parse(address)?.origin === this.worker;
  }

  /** The headers to read an address with: the key for the online worker, and nothing for any other address. */
  async headers(address: string): Promise<Record<string, string>> {
    if (!this.needsKey(address)) return {};
    const old = await this.#key?.catch(() => null);
    // A new one a few minutes early, so a key does not stop in the middle of a request.
    if (!old || old.expiresAt - Date.now() < 5 * 60_000) this.#key = this.#newKey();
    return { Authorization: `Bearer ${(await this.#key!).key}` };
  }

  async #newKey(): Promise<ViewKey> {
    const answer = await fetch("/api/worker-key", { method: "POST", signal: AbortSignal.timeout(15_000) });
    if (answer.status === 401) throw new Error("You are signed out. Sign in again.");
    if (!answer.ok) throw new Error("The site could not get a key for the online worker. Try again in a minute.");
    const { key, expiresAt } = (await answer.json()) as { key: string; expiresAt: string };
    return { key, expiresAt: Date.parse(expiresAt) };
  }
}

/** The sign-in, coming back to the page that is open now. */
export const signInAddress = () => `/api/auth/signin?return=${encodeURIComponent(location.pathname + location.hash)}`;

/** Sign in, or the name with a way out, in the page's header. Nothing where nobody can sign in. */
export async function showAccount(place: HTMLElement, session: Session): Promise<void> {
  await session.ready;
  if (!session.signIn) return;
  if (session.name === null) {
    const link = el("a", { class: "link", text: "Sign in", attrs: { id: "sign-in" } });
    link.href = signInAddress();
    link.addEventListener("click", () => (link.href = signInAddress())); // back to the run that is open now
    place.replaceChildren(link);
    return;
  }
  const form = el("form", { class: "account", attrs: { method: "post", action: "/api/auth/signout" } });
  form.append(el("span", { class: "account-name", text: session.name }), el("button", { class: "linklike", text: "Sign out", attrs: { type: "submit" } }));
  const admin = location.pathname.startsWith("/admin") ? [] : [el("a", { class: "link", text: "Admin", attrs: { href: "/admin" } })];
  place.replaceChildren(...admin, form);
  if (session.feedback) await showFeedback(place, session.feedback);
}

/** FeedbackKit's button and dialog. Its elements are only loaded for someone who can use them. */
async function showFeedback(place: HTMLElement, endpoint: string): Promise<void> {
  try {
    await import("feedback-kit/elements");
  } catch {
    return; // the page works without it
  }
  const reporter = document.createElement("feedback-reporter");
  for (const [name, value] of Object.entries({ endpoint, "token-url": "/api/feedback-token", "logged-in": "", recipient: "Sjoerd" })) reporter.setAttribute(name, value);
  document.body.append(reporter);
  place.prepend(document.createElement("feedback-button"));
}
