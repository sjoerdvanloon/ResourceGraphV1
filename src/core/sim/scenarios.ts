// The built-in scenarios. Each turns the same knobs (fan-out, max nodes, ...) into a different shape of graph.
import { pick, poisson, type Rng } from "../rng.ts";
import type { Scenario, ScenarioContext, SimResource, Spawn } from "./engine.ts";
import { caseManagement } from "./case-management.ts";

const count = (rng: Rng, mean: number, min = 0) => Math.max(min, poisson(rng, mean));

/**
 * A cloud deployment: a tenant with subscriptions, resource groups, services and their parts. Virtual machines depend
 * on a subnet and databases on a key vault in the same resource group (dependency edges).
 */
export const cloudDeployment: Scenario = {
  id: "cloud",
  name: "Cloud deployment",
  description: "Tenant → subscriptions → resource groups → services → disks, subnets, endpoints. VMs depend on a subnet, databases on a key vault.",
  types: ["Tenant", "Subscription", "ResourceGroup", "Network", "Subnet", "Compute", "Disk", "Database", "Storage", "Queue", "Cache", "API", "Endpoint", "KeyVault", "Secret"],
  defaults: { fanOut: 6, latencyMs: 400 },
  roots: () => [{ type: "Tenant", label: "tenant", id: "tenant" }],
  children(parent, ctx) {
    const { rng, settings } = ctx;
    const f = settings.fanOut;
    const out: Spawn[] = [];
    switch (parent.type) {
      case "Tenant":
        for (let i = 0; i < Math.max(1, Math.round(f * 0.8)); i++)
          out.push({ type: "Subscription", label: `${pick(rng, ["prod", "test", "dev", "shared", "data", "edge"])}-sub-${i + 1}` });
        break;
      case "Subscription":
        for (let i = 0; i < count(rng, f * 2, 1); i++)
          out.push({ type: "ResourceGroup", label: `rg-${pick(rng, ["web", "api", "data", "ml", "ops", "auth", "pay", "search"])}-${i + 1}` });
        break;
      case "ResourceGroup": {
        const rg = parent.id;
        const vault = `${rg}/kv`;
        out.push({ type: "Network", label: `vnet-${parent.label}`, id: `${rg}/vnet`, data: { rg } });
        out.push({ type: "KeyVault", label: `kv-${parent.label}`, id: vault, data: { rg } });
        for (let i = 0; i < count(rng, f * 3, 2); i++) {
          const type = pick(rng, ["Compute", "Compute", "Database", "Storage", "Queue", "Cache", "API", "API"]);
          const name = `${type.toLowerCase()}-${i + 1}`;
          out.push({ type, label: `${name}.${parent.label}`, id: `${rg}/${name}`, data: { rg }, dependsOn: type === "Database" ? [vault] : [] });
        }
        break;
      }
      case "Network":
        for (let i = 0; i < count(rng, 3, 1); i++) out.push({ type: "Subnet", label: `snet-${i + 1}.${parent.label}` });
        break;
      case "Compute": {
        const subnet = findIn(ctx, String(parent.data.rg), "Subnet");
        if (subnet) out.push({ existing: subnet });
        for (let i = 0; i < count(rng, 1.5, 1); i++) out.push({ type: "Disk", label: `disk-${i + 1}.${parent.label}` });
        break;
      }
      case "Database":
        for (let i = 0; i < count(rng, 1.2); i++) out.push({ type: "Storage", label: `backup-${i + 1}.${parent.label}` });
        break;
      case "API":
        for (let i = 0; i < count(rng, f * 0.8, 1); i++) out.push({ type: "Endpoint", label: `${pick(rng, ["GET", "POST", "PUT", "DELETE"])} /${pick(rng, ["users", "orders", "items", "search", "login", "health"])}/${i + 1}` });
        break;
      case "KeyVault":
        for (let i = 0; i < count(rng, 2); i++) out.push({ type: "Secret", label: `secret-${i + 1}.${parent.label}` });
        break;
    }
    return out;
  },
  latencyFactor(r) {
    return ({ Database: 3, Compute: 2.5, Network: 1.5, ResourceGroup: 0.6, Endpoint: 0.4, Secret: 0.3 } as Record<string, number>)[r.type] ?? 1;
  },
  callLabel: (r) => `PUT /${r.type.toLowerCase()}s/${r.label}`,
  steps: {
    Tenant: { collection: "Accounts", operation: "getTenant" },
    Subscription: { collection: "Accounts", operation: "listSubscriptions" },
    ResourceGroup: { collection: "Resource groups", operation: "deployResourceGroup" },
    Network: { collection: "Networking", operation: "deployNetwork" },
    Subnet: { collection: "Networking", operation: "deploySubnet" },
    Compute: { collection: "Services", operation: "deployVm" },
    Disk: { collection: "Services", operation: "attachDisk" },
    Database: { collection: "Services", operation: "deployDatabase" },
    Storage: { collection: "Services", operation: "deployStorage" },
    Queue: { collection: "Services", operation: "deployQueue" },
    Cache: { collection: "Services", operation: "deployCache" },
    API: { collection: "APIs", operation: "deployApi" },
    Endpoint: { collection: "APIs", operation: "addEndpoint" },
    KeyVault: { collection: "Secrets", operation: "deployKeyVault" },
    Secret: { collection: "Secrets", operation: "setSecret" },
  },
};

/** A web crawler: pages link to pages (many links lead to pages already seen: dependency edges) and to assets. */
export const webCrawler: Scenario = {
  id: "crawler",
  name: "Web crawler",
  description: "Fetch a page, find its links and assets, fetch those. Links to pages already seen become dependency edges.",
  types: ["Page", "Image", "Script", "Stylesheet", "External"],
  defaults: { fanOut: 6, latencyMs: 250, concurrency: 32 },
  roots: () => [{ type: "Page", label: "/", id: "/" }],
  children(parent, ctx) {
    if (parent.type !== "Page" || parent.depth >= 9) return [];
    const { rng, settings } = ctx;
    const out: Spawn[] = [];
    const fill = ctx.resources.size / settings.maxNodes;
    for (let i = 0; i < count(rng, settings.fanOut * 1.4, 1); i++) {
      const roll = rng();
      if (roll < 0.12) out.push({ type: pick(rng, ["Image", "Image", "Script", "Stylesheet"]), label: `${parent.label.replace(/\/$/, "")}/asset-${i + 1}.${pick(rng, ["png", "js", "css", "svg"])}` });
      else if (roll < 0.17) out.push({ type: "External", label: `https://${pick(rng, ["cdn", "docs", "status", "news", "shop"])}.example.org/${i + 1}` });
      else if (rng() < 0.15 + fill * 0.6 && ctx.resources.size > 3) {
        // A link back to a page we already know.
        const known = randomOfType(ctx, "Page");
        if (known && known !== parent.id) out.push({ existing: known });
      } else {
        const segment = pick(rng, ["blog", "docs", "about", "products", "team", "news", "help", "tags", "archive", "guides"]);
        out.push({ type: "Page", label: `${parent.label.replace(/\/$/, "")}/${segment}-${i + 1}` });
      }
    }
    return out;
  },
  latencyFactor: (r) => ({ External: 3, Image: 0.6, Script: 0.5, Stylesheet: 0.4 } as Record<string, number>)[r.type] ?? 1,
  callLabel: (r) => `GET ${r.label}`,
  steps: {
    Page: { collection: "Pages", operation: "fetchPage" },
    Image: { collection: "Assets", operation: "fetchImage" },
    Script: { collection: "Assets", operation: "fetchScript" },
    Stylesheet: { collection: "Assets", operation: "fetchStylesheet" },
    External: { collection: "External links", operation: "checkLink" },
  },
};

const SYLLABLES = ["re", "act", "lo", "dash", "ex", "press", "zod", "vi", "te", "es", "chalk", "de", "bug", "semver", "glob", "yaml", "rx", "mime", "uuid", "qs", "cors", "ws", "pino", "ky", "nano", "id", "fast", "json", "path", "ini"];
const SUFFIXES = ["", "", "", "-utils", "-core", "-parser", "-plugin", "-types", "-cli", "-compat"];

/** A package resolver: an app's dependencies, their dependencies, and so on. Popular packages are shared (dependency edges). */
export const packageResolver: Scenario = {
  id: "packages",
  name: "Package resolver",
  description: "Resolve an app's dependency tree from a registry. Popular packages are needed by many and resolved once (dependency edges).",
  types: ["Workspace", "Package", "DevPackage", "PeerPackage", "NativePackage"],
  defaults: { fanOut: 5, latencyMs: 180, concurrency: 16 },
  roots: () => [{ type: "Workspace", label: "my-app", id: "my-app" }],
  children(parent, ctx) {
    const { rng, settings } = ctx;
    const pool = packagePool(ctx);
    const out: Spawn[] = [];
    if (parent.depth >= 14) return out;
    const mean = parent.depth === 0 ? settings.fanOut * 3 : settings.fanOut * Math.pow(0.92, parent.depth);
    for (let i = 0; i < count(rng, mean); i++) {
      // Popular packages (low indexes) are picked far more often, which makes diamonds.
      const name = pool[Math.floor(pool.length * Math.pow(rng(), 1.5))];
      const id = `pkg:${name}`;
      if (ctx.resources.has(id)) {
        if (id !== parent.id) out.push({ existing: id });
        continue;
      }
      if (out.some((s) => "id" in s && s.id === id)) continue;
      const roll = rng();
      const type = parent.depth === 0 && roll < 0.3 ? "DevPackage" : roll < 0.06 ? "PeerPackage" : roll < 0.1 ? "NativePackage" : "Package";
      out.push({ type, label: `${name}@${1 + Math.floor(rng() * 9)}.${Math.floor(rng() * 20)}.${Math.floor(rng() * 10)}`, id });
    }
    return out;
  },
  latencyFactor: (r) => (r.type === "NativePackage" ? 6 : 1),
  callLabel: (r) => (r.type === "Workspace" ? "read package.json" : `GET registry/${r.id.slice(4)}`),
  steps: {
    Workspace: { collection: "Workspace", operation: "readManifest" },
    Package: { collection: "Packages", operation: "resolvePackage" },
    DevPackage: { collection: "Packages", operation: "resolveDevPackage" },
    PeerPackage: { collection: "Packages", operation: "resolvePeerPackage" },
    NativePackage: { collection: "Native builds", operation: "buildNative" },
  },
};

export const SCENARIOS: readonly Scenario[] = [caseManagement, cloudDeployment, webCrawler, packageResolver];

/** The newest resource of `type` in resource group `rg`. */
function findIn(ctx: ScenarioContext, rg: string, type: string): string | undefined {
  const ids = ctx.byType.get(type) ?? [];
  for (let i = ids.length - 1; i >= 0; i--) if ((ctx.resources.get(ids[i]) as SimResource).data.rg === rg) return ids[i];
  return undefined;
}

function randomOfType(ctx: ScenarioContext, type: string): string | undefined {
  const ids = ctx.byType.get(type);
  return ids?.length ? ids[Math.floor(ctx.rng() * ids.length)] : undefined;
}

const pools = new WeakMap<object, string[]>();

/** A stable list of made-up package names for one run, large enough for maxNodes. */
function packagePool(ctx: ScenarioContext): string[] {
  const existing = pools.get(ctx.resources);
  if (existing) return existing;
  const names = new Set<string>();
  const size = Math.max(40, Math.round(ctx.settings.maxNodes * 1.3));
  let n = 0;
  while (names.size < size && n++ < size * 20) {
    const a = SYLLABLES[(n * 7) % SYLLABLES.length];
    const b = SYLLABLES[Math.floor(ctx.rng() * SYLLABLES.length)];
    const suffix = SUFFIXES[Math.floor(ctx.rng() * SUFFIXES.length)];
    const scope = ctx.rng() < 0.15 ? `@${SYLLABLES[Math.floor(ctx.rng() * SYLLABLES.length)]}/` : "";
    const name = `${scope}${a}${b}${suffix}`;
    names.add(names.has(name) ? `${name}${Math.floor(n / SYLLABLES.length)}` : name);
  }
  const list = [...names];
  pools.set(ctx.resources, list);
  return list;
}
