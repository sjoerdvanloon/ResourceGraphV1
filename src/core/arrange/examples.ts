// Example arrangements and blocks for the case-management test API (made-up names only), and a simulated history of
// pipelines so a first visit has something to show.
import type { Arrangement, Block, BlueprintNode } from "./blueprint.ts";

const AT = "2026-12-01T09:00:00.000Z";

export const EXAMPLE_BLOCKS: Block[] = [
  {
    id: "ten-users",
    name: "Ten users",
    description: "user-01 … user-10, shared by the suite",
    updatedAt: AT,
    node: { id: "users", label: "Ten users", kind: "User", count: 10, pattern: "user-{nn}", reuse: "suite", ifExists: "reuse", cleanup: "keep" },
  },
  {
    id: "support-team",
    name: "Support team with members",
    description: "Team Support, 4 members from Ten users",
    updatedAt: AT,
    node: {
      id: "support",
      label: "Team Support",
      kind: "Team",
      pattern: "Support",
      reuse: "suite",
      handle: "teams.support",
      children: [
        { id: "supportMembers", label: "Members", note: "user-01 … user-04", kind: "Membership", count: 4, pattern: "{parent} member {n}", dependsOn: ["users"], reuse: "suite", ifExists: "skip", batch: 4, handle: "teams.support.members" },
      ],
    },
  },
  {
    id: "managers-group",
    name: "Managers group",
    description: "Group Managers, 2 members",
    updatedAt: AT,
    node: {
      id: "managers",
      label: "Group Managers",
      kind: "Group",
      pattern: "Managers",
      reuse: "suite",
      handle: "groups.managers",
      children: [{ id: "managerMembers", label: "Members", kind: "Membership", count: 2, pattern: "{parent} member {n}", dependsOn: ["users"], reuse: "suite", ifExists: "skip", handle: "groups.managers.members" }],
    },
  },
  {
    id: "leave-request-type",
    name: "Leave request type",
    description: "Case type with handle and approve permissions",
    updatedAt: AT,
    node: {
      id: "leaveRequest",
      label: "Leave request",
      note: "case type",
      kind: "CaseType",
      pattern: "Leave request",
      reuse: "pipeline",
      handle: "caseTypes.leaveRequest",
      children: [
        { id: "permSupport", label: "Support may handle", note: "permission", kind: "Permission", pattern: "Support handles {parent}", dependsOn: ["support"], reuse: "pipeline", ifExists: "skip", handle: "permissions.supportHandle" },
        { id: "permManagers", label: "Managers may approve", note: "permission", kind: "Permission", pattern: "Managers approve {parent}", dependsOn: ["managers"], reuse: "pipeline", ifExists: "skip", handle: "permissions.managersApprove" },
      ],
    },
  },
  {
    id: "cases-with-actors",
    name: "Cases with actors",
    description: "N cases of a type, a reporter and a handler each",
    updatedAt: AT,
    node: {
      id: "cases",
      label: "Cases",
      kind: "Case",
      count: 12,
      pattern: "CASE-{nnn}",
      dependsOn: ["users"],
      reuse: "test",
      children: [
        { id: "reporter", label: "Reporter", note: "any of Ten users", kind: "Actor", pattern: "{parent} reporter", dependsOn: ["users"], reuse: "test", handle: "users.reporter" },
        { id: "handler", label: "Handler", note: "one of the users", kind: "Actor", pattern: "{parent} handler", dependsOn: ["users"], reuse: "test", handle: "users.handler" },
      ],
    },
  },
];

const cases = (count: number, pattern: string, type: string, typeLabel: string): BlueprintNode => ({
  id: "cases",
  label: "Cases",
  note: `of ${typeLabel}`,
  block: "cases-with-actors",
  count,
  pattern,
  dependsOn: [type, "users"],
  attrs: { caseType: typeLabel },
});

export const EXAMPLE_ARRANGEMENTS: Arrangement[] = [
  {
    id: "leave-request-team",
    name: "Leave request, handled by a team",
    suite: "Case handling",
    tests: 14,
    description: "Ten users, Support team, Leave request type, 12 cases",
    revision: 3,
    changes: [
      { revision: 1, at: "2026-11-02T09:00:00.000Z", note: "first version" },
      { revision: 2, at: "2026-11-16T09:00:00.000Z", note: "users shared" },
      { revision: 3, at: "2026-11-30T09:00:00.000Z", note: "8 calls at once" },
    ],
    updatedAt: AT,
    nodes: [
      { id: "users", label: "Ten users", block: "ten-users" },
      { id: "teams", label: "Groups and teams", children: [{ id: "support", label: "Team Support", block: "support-team" }, { id: "managers", label: "Group Managers", block: "managers-group" }] },
      { id: "leaveRequest", label: "Leave request", block: "leave-request-type" },
      cases(12, "LR-{nnn}", "leaveRequest", "Leave request"),
    ],
  },
  {
    id: "damage-report-approval",
    name: "Damage report with approval",
    suite: "Case handling",
    tests: 9,
    description: "Ten users, Managers group, Damage report type, 5 cases",
    revision: 2,
    changes: [
      { revision: 1, at: "2026-11-02T09:00:00.000Z", note: "first version" },
      { revision: 2, at: "2026-11-23T09:00:00.000Z", note: "approval added" },
    ],
    updatedAt: AT,
    nodes: [
      { id: "users", label: "Ten users", block: "ten-users" },
      { id: "managers", label: "Group Managers", block: "managers-group" },
      {
        id: "damageReport",
        label: "Damage report",
        note: "case type",
        kind: "CaseType",
        pattern: "Damage report",
        reuse: "pipeline",
        handle: "caseTypes.damageReport",
        children: [{ id: "permApprove", label: "Managers may approve", kind: "Permission", pattern: "Managers approve {parent}", dependsOn: ["managers"], reuse: "pipeline", ifExists: "skip" }],
      },
      cases(5, "DR-{nnn}", "damageReport", "Damage report"),
    ],
  },
  {
    id: "empty-case-type",
    name: "Empty case type",
    suite: "Case handling",
    tests: 6,
    description: "One user, one case type, no cases",
    revision: 1,
    updatedAt: AT,
    nodes: [
      { id: "owner", label: "Owner", kind: "User", pattern: "type-owner", reuse: "test" },
      {
        id: "emptyType",
        label: "Empty type",
        note: "case type",
        kind: "CaseType",
        pattern: "Empty type",
        reuse: "test",
        children: [{ id: "ownerMayHandle", label: "Owner may handle", kind: "Permission", pattern: "Owner handles {parent}", dependsOn: ["owner"], reuse: "test" }],
      },
    ],
  },
  {
    id: "permission-matrix",
    name: "Permission matrix",
    suite: "Permissions",
    tests: 22,
    description: "Ten users, 3 groups, 2 teams, 3 types, 21 permissions",
    revision: 1,
    updatedAt: AT,
    nodes: [
      { id: "users", label: "Ten users", block: "ten-users", reuse: "pipeline" },
      {
        id: "groups",
        label: "Groups",
        kind: "Group",
        count: 3,
        pattern: "Matrix group {n}",
        reuse: "pipeline",
        children: [{ id: "groupMembers", label: "Members", kind: "Membership", count: 22, pattern: "{parent} member {n}", dependsOn: ["users"], reuse: "pipeline", ifExists: "skip" }],
      },
      { id: "teams", label: "Teams", kind: "Team", count: 2, pattern: "Matrix team {n}", reuse: "pipeline" },
      { id: "types", label: "Case types", kind: "CaseType", count: 3, pattern: "Matrix type {n}", reuse: "pipeline" },
      { id: "grants", label: "Permissions", kind: "Permission", count: 21, pattern: "Grant {nn}", dependsOn: ["types", "groups", "teams"], reuse: "pipeline", ifExists: "skip" },
    ],
  },
  {
    id: "large-search-set",
    name: "Large search set",
    suite: "Search",
    tests: 11,
    description: "50 users, 120 cases over 3 types",
    revision: 1,
    concurrency: 8,
    updatedAt: AT,
    nodes: [
      { id: "searchUsers", label: "Fifty users", kind: "User", count: 50, pattern: "searcher-{nn}", reuse: "pipeline", handle: "users" },
      { id: "searchTypes", label: "Case types", kind: "CaseType", count: 3, pattern: "Search type {n}", reuse: "pipeline", handle: "caseTypes" },
      {
        id: "searchCases",
        label: "Cases",
        kind: "Case",
        count: 120,
        pattern: "SR-{nnn}",
        dependsOn: ["searchTypes", "searchUsers"],
        reuse: "pipeline",
        handle: "cases",
        children: [
          { id: "searchReporters", label: "Reporters", kind: "Actor", pattern: "{parent} reporter", dependsOn: ["searchUsers"], reuse: "pipeline", handle: "cases.reporters" },
          { id: "searchHandlers", label: "Handlers", kind: "Actor", pattern: "{parent} handler", dependsOn: ["searchUsers"], reuse: "pipeline", handle: "cases.handlers" },
        ],
      },
    ],
  },
  {
    id: "reporter-only",
    name: "Reporter only",
    suite: "Portal",
    tests: 8,
    description: "One user, reporter rights on Complaint",
    revision: 1,
    updatedAt: AT,
    nodes: [
      { id: "complaint", label: "Complaint", note: "case type", kind: "CaseType", pattern: "Complaint", reuse: "pipeline", handle: "caseTypes.complaint" },
      { id: "reporter", label: "Reporter", kind: "User", pattern: "portal-reporter", reuse: "test", handle: "users.reporter" },
      { id: "reporterRights", label: "Reporter rights", kind: "Permission", pattern: "Report on Complaint", dependsOn: ["complaint", "reporter"], reuse: "test" },
    ],
  },
];

/** How an arrangement looked at an earlier revision, for the simulated history's markers. */
export function atRevision(arrangement: Arrangement, revision: number): Arrangement {
  if (revision >= arrangement.revision) return arrangement;
  const copy: Arrangement = JSON.parse(JSON.stringify(arrangement));
  copy.revision = revision;
  if (arrangement.id === "leave-request-team") {
    // Before revision 3 it ran 4 calls at once; before revision 2 the users were made for every test.
    copy.concurrency = 4;
    if (revision < 2) copy.nodes[0] = { ...copy.nodes[0], reuse: "test" };
  }
  if (arrangement.id === "damage-report-approval" && revision < 2) copy.nodes.splice(2, 1, { ...copy.nodes[2], children: [] });
  return copy;
}

/** The simulated history: pipelines, each arranging every example once, with the revision each used. */
export function historyPlan(pipelines = 10): { pipeline: number; arrangement: Arrangement; revision: number }[] {
  const plan: { pipeline: number; arrangement: Arrangement; revision: number }[] = [];
  for (let p = 0; p < pipelines; p++)
    for (const a of EXAMPLE_ARRANGEMENTS) {
      const revision = a.id === "leave-request-team" ? (p < 3 ? 1 : p < 6 ? 2 : 3) : a.id === "damage-report-approval" ? (p < 5 ? 1 : 2) : a.revision;
      plan.push({ pipeline: p + 1, arrangement: a, revision });
    }
  return plan;
}
