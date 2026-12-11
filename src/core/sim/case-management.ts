// The case-management scenario: a creation script that sets up users, groups and teams, gives them permissions on case
// types, and reports cases. Unlike the discovery scenarios, everything is planned up front and each resource waits
// until the resources it needs are created:
//   a membership needs its user and its group or team;
//   a permission needs its group, team or user and its case type;
//   a case needs its case type and the user who reports it;
//   an actor links a case to a user (its reporter and its handler), so it needs both.
// Latency is per kind, with jitter; memberships, permissions, cases, actors and users can be created in batches.
// Each kind is created by a step (collection and operation, as in the steps view); case, actor and permission calls
// carry the case type as an attribute. Every name is made up.
import type { Scenario, ScenarioContext, ScenarioParam, SimResource, Spawn, StepDef } from "./engine.ts";
import { pick } from "../rng.ts";

export const CASE_KINDS = ["User", "Group", "Team", "CaseType", "Membership", "Permission", "Case", "Actor"] as const;
export type CaseKind = (typeof CASE_KINDS)[number];

const DEFAULT_LATENCY: Record<CaseKind, number> = {
  User: 400,
  Group: 250,
  Team: 250,
  CaseType: 600,
  Membership: 120,
  Permission: 200,
  Case: 500,
  Actor: 150,
};

export const CASE_STEPS: Record<CaseKind, StepDef> = {
  User: { collection: "Users", operation: "createUser" },
  Group: { collection: "Groups & teams", operation: "createGroup" },
  Team: { collection: "Groups & teams", operation: "createTeam" },
  Membership: { collection: "Groups & teams", operation: "addMember" },
  CaseType: { collection: "Case types", operation: "createCaseType" },
  Permission: { collection: "Case types", operation: "grantPermission" },
  Case: { collection: "Cases", operation: "createCase" },
  Actor: { collection: "Cases", operation: "linkActor" },
};

const BATCHABLE: readonly CaseKind[] = ["User", "Membership", "Permission", "Case", "Actor"];

const PARAMS: ScenarioParam[] = [
  { key: "users", label: "Users", min: 1, max: 2000, step: 1, value: 10, group: "counts" },
  { key: "groups", label: "Groups", min: 1, max: 200, step: 1, value: 3, group: "counts" },
  { key: "teams", label: "Teams", min: 0, max: 100, step: 1, value: 2, group: "counts" },
  { key: "caseTypes", label: "Case types", min: 1, max: 100, step: 1, value: 3, group: "counts" },
  { key: "casesPerType", label: "Cases per case type", min: 0, max: 200, step: 1, value: 4, group: "counts" },
  ...CASE_KINDS.map(
    (kind): ScenarioParam => ({
      key: `latency.${kind}`,
      label: `${kindLabel(kind)} latency (ms)`,
      min: 10,
      max: 5000,
      step: 10,
      value: DEFAULT_LATENCY[kind],
      group: "latency",
    }),
  ),
  { key: "jitter", label: "Jitter (± %)", min: 0, max: 90, step: 5, value: 40, group: "latency" },
  ...BATCHABLE.map(
    (kind): ScenarioParam => ({
      key: `batch.${kind}`,
      label: `${kindLabel(kind)} batch size`,
      min: 1,
      max: 50,
      step: 1,
      value: 1,
      group: "batch",
    }),
  ),
];

export function kindLabel(kind: string): string {
  if (kind === "CaseType") return "Case type";
  return kind;
}

const FIRST = [
  "Ada", "Bram", "Cleo", "Daan", "Elin", "Fenna", "Gijs", "Hana", "Ivo", "Juno", "Kees", "Lina", "Mats", "Noor",
  "Otto", "Pien", "Quin", "Roos", "Sem", "Tess", "Uma", "Vince", "Wren", "Xavi", "Yara", "Zeno",
];
const GROUPS = [
  "Intake desk", "Field crew", "Back office", "Review board", "Night shift", "Help line", "Records room", "Quality circle",
];
const TEAMS = ["Heron", "Lynx", "Otter", "Kestrel", "Badger", "Marten", "Plover", "Stoat"];
const CASE_TYPES = [
  "Noise report", "Lost property", "Permit request", "Damage report", "Access request", "Billing question",
  "Data correction", "Parking appeal", "Repair order", "Complaint",
];
const SUBJECTS = [
  "Loud music after midnight", "Bicycle left at the gate", "Window cracked in hall B", "Badge stopped working",
  "Invoice charged twice", "Wrong address on file", "Street lamp flickering", "Leaking tap in the kitchen",
  "Package not delivered", "Fence needs a permit", "Ticket under the wiper", "Lift stuck on floor 3",
];
const ROLES = ["reader", "handler", "manager"];

function nth(list: readonly string[], i: number): string {
  const base = list[i % list.length];
  const round = Math.floor(i / list.length);
  return round === 0 ? base : `${base} ${round + 1}`;
}

function count(ctx: ScenarioContext, key: string): number {
  return Math.round(ctx.params[key] ?? 0);
}

/** Two different members of `list` (or the same one when there is only one). */
function twoOf(list: readonly string[], rng: () => number): [string, string] {
  const a = pick(rng, list);
  if (list.length < 2) return [a, a];
  let b = pick(rng, list);
  while (b === a) b = pick(rng, list);
  return [a, b];
}

function plan(ctx: ScenarioContext): Spawn[] {
  const { rng } = ctx;
  const spawns: Spawn[] = [];
  const users: string[] = [];
  const groups: string[] = [];
  const teams: string[] = [];
  const caseTypes: string[] = [];
  const caseTypeName = new Map<string, string>();

  for (let i = 0; i < count(ctx, "users"); i++) {
    const id = `user-${i + 1}`;
    users.push(id);
    const initial = String.fromCharCode(65 + ((i * 7) % 26));
    spawns.push({ type: "User", id, label: `${nth(FIRST, i)} ${initial}.` });
  }
  for (let i = 0; i < count(ctx, "groups"); i++) {
    const id = `group-${i + 1}`;
    groups.push(id);
    spawns.push({ type: "Group", id, label: nth(GROUPS, i) });
  }
  for (let i = 0; i < count(ctx, "teams"); i++) {
    const id = `team-${i + 1}`;
    teams.push(id);
    spawns.push({ type: "Team", id, label: `Team ${nth(TEAMS, i)}` });
  }
  for (let i = 0; i < count(ctx, "caseTypes"); i++) {
    const id = `casetype-${i + 1}`;
    caseTypes.push(id);
    caseTypeName.set(id, nth(CASE_TYPES, i));
    spawns.push({ type: "CaseType", id, label: nth(CASE_TYPES, i), data: { caseType: nth(CASE_TYPES, i) } });
  }

  // Memberships: every user joins a group (sometimes two) and, when there are teams, one team.
  for (const user of users) {
    const joined = new Set([pick(rng, groups)]);
    if (groups.length > 1 && rng() < 0.4) joined.add(pick(rng, groups));
    if (teams.length) joined.add(pick(rng, teams));
    for (const target of joined)
      spawns.push({
        type: "Membership",
        id: `member:${user}>${target}`,
        label: `${user} in ${target}`,
        parent: target,
        dependsOn: [user, target],
      });
  }

  // Permissions: each case type gives a role to a group or two, a team, and now and then a single user.
  for (const caseType of caseTypes) {
    const holders = new Set([pick(rng, groups)]);
    if (groups.length > 1 && rng() < 0.5) holders.add(pick(rng, groups));
    if (teams.length) holders.add(pick(rng, teams));
    if (rng() < 0.25) holders.add(pick(rng, users));
    for (const holder of holders) {
      const role = holder.startsWith("user-") ? "manager" : pick(rng, ROLES.slice(0, 2));
      spawns.push({
        type: "Permission",
        id: `perm:${holder}>${caseType}`,
        label: `${role} on ${caseType} for ${holder}`,
        parent: caseType,
        dependsOn: [holder, caseType],
        data: { role, caseType: caseTypeName.get(caseType) ?? caseType },
      });
    }
  }

  // Cases: each has a subject and is reported by a user; then its actors link it to its reporter and its handler.
  let caseNumber = 0;
  const actors: Spawn[] = [];
  for (const caseType of caseTypes) {
    const typeName = caseTypeName.get(caseType) ?? caseType;
    for (let i = 0; i < count(ctx, "casesPerType"); i++) {
      caseNumber++;
      const id = `case-${caseNumber}`;
      const [reporter, handler] = twoOf(users, rng);
      spawns.push({
        type: "Case",
        id,
        label: `#${caseNumber} ${pick(rng, SUBJECTS)}`,
        parent: caseType,
        dependsOn: [caseType, reporter],
        data: { reporter, handler, caseType: typeName },
      });
      for (const [role, user] of [["reporter", reporter], ["handler", handler]] as const)
        actors.push({
          type: "Actor",
          id: `actor:${id}>${role}`,
          label: `${user} as ${role} of #${caseNumber}`,
          parent: id,
          dependsOn: [user, id],
          data: { role, caseType: typeName },
        });
    }
  }
  spawns.push(...actors);
  return spawns;
}

export const caseManagement: Scenario = {
  id: "cases",
  name: "Case management",
  description:
    "A creation script: users, groups and teams, memberships, permissions on case types, and cases with a reporter and a handler linked as actors. Each resource waits for the ones it needs; latency is per kind.",
  types: CASE_KINDS,
  steps: CASE_STEPS,
  attributes(resource: SimResource): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    if (resource.type === "Case" || resource.type === "Actor" || resource.type === "Permission") {
      if (typeof resource.data.caseType === "string") out.caseType = resource.data.caseType;
    }
    if ((resource.type === "Actor" || resource.type === "Permission") && typeof resource.data.role === "string") out.role = resource.data.role;
    return out;
  },
  defaults: { concurrency: 8, failureRate: 0.02, maxRetries: 2, maxNodes: 20000 },
  knobs: ["concurrency", "failureRate", "maxRetries"],
  params: PARAMS,
  waitForDependencies: true,
  roots: plan,
  children: () => [],
  latencyFactor: () => 1,
  baseLatency(resource: SimResource, ctx: ScenarioContext): number {
    return ctx.params[`latency.${resource.type}`] ?? 300;
  },
  jitter: (ctx) => (ctx.params.jitter ?? 40) / 100,
  batchSize(type: string, ctx: ScenarioContext): number {
    return ctx.params[`batch.${type}`] ?? 1;
  },
  callLabel(resource: SimResource): string {
    if (resource.type === "Membership") return "POST /memberships";
    if (resource.type === "Permission") return "POST /permissions";
    if (resource.type === "CaseType") return "POST /case-types";
    if (resource.type === "Case") return `POST /case-types/${resource.parent ?? "?"}/cases`;
    if (resource.type === "Actor") return `POST /cases/${resource.parent ?? "?"}/actors`;
    return `POST /${resource.type.toLowerCase()}s`;
  },
};
