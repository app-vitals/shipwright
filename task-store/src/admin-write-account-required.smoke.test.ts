/**
 * task-store/src/admin-write-account-required.smoke.test.ts
 *
 * account-consistency-7.1 route contracts (in-process `app.request()`, fake
 * services): an admin-token write with no resolvable account is a 422 whose
 * error names `accountId` — PR claim and census, system-cron create, patrol
 * findings, cron runs, coverage and readiness snapshots, and the
 * single-session routes. The same write with `?accountId=` reaches the
 * service stamped with that account. Nothing falls back to the default
 * account.
 */

import { describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { resolveWriteAccount } from "./account-scope.ts";
import { createTaskStoreApp } from "./app.ts";
import type { CoverageSnapshotServiceLike } from "./coverage-snapshot-service.ts";
import type { PatrolFindingServiceLike } from "./patrol-finding-service.ts";
import {
  type ClaimInput,
  type PullRequestServiceLike,
  resolveClaimInput,
} from "./pull-request-service.ts";
import type { ReadinessSnapshotServiceLike } from "./readiness-snapshot-service.ts";
import type { RepoCronRunServiceLike } from "./repo-cron-run-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { SystemCronServiceLike } from "./system-cron-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import type { TokenServiceLike } from "./token-service.ts";

const TOKEN = "admin-token";

const tokenService: TokenServiceLike = {
  async create() {
    throw new Error("unused");
  },
  async validate(raw: string) {
    return raw === TOKEN ? { id: "tok-1", agentId: null } : null;
  },
  async revoke() {
    return null;
  },
  async list() {
    return [];
  },
  async update() {
    return null;
  },
};

/** Every fake records the account each write was stamped with. */
function makeApp(opts: { accountsForSlug?: string[] } = {}) {
  const accounts: string[] = [];
  const record = (accountId: unknown) => {
    accounts.push(String(accountId));
  };

  const pullRequestService = {
    async claim(
      principal: Principal,
      input: ClaimInput,
      accountOverride?: string,
    ) {
      record(resolveClaimInput(principal, input, accountOverride).accountId);
      return { status: 201, record: { id: "pr-1" } };
    },
    async census(
      principal: Principal,
      _entries: unknown,
      accountOverride?: string,
    ) {
      record(resolveWriteAccount(principal, accountOverride));
      return [];
    },
  } as unknown as PullRequestServiceLike;

  const systemCronService = {
    assertCanWrite() {},
    async create(
      principal: Principal,
      data: { id: string },
      accountOverride?: string,
    ) {
      const accountId = resolveWriteAccount(principal, accountOverride);
      record(accountId);
      return { id: data.id, accountId };
    },
  } as unknown as SystemCronServiceLike;

  const patrolFindingService = {
    async upsertBatch(input: { accountId?: string }, scope: Principal) {
      record(resolveWriteAccount(scope, input.accountId));
      return [];
    },
  } as unknown as PatrolFindingServiceLike;

  const repoCronRunService = {
    async record(input: { accountId?: string }, scope: Principal) {
      record(resolveWriteAccount(scope, input.accountId));
      return { id: "run-1" };
    },
  } as unknown as RepoCronRunServiceLike;

  const coverageSnapshotService = {
    async record(input: { accountId?: string }, scope: Principal) {
      record(resolveWriteAccount(scope, input.accountId));
      return { snapshot: { id: "cov-1" }, created: true };
    },
  } as unknown as CoverageSnapshotServiceLike;

  const readinessSnapshotService = {
    async record(input: { accountId?: string }, scope: Principal) {
      record(resolveWriteAccount(scope, input.accountId));
      return { snapshot: { id: "rdy-1" }, created: true };
    },
  } as unknown as ReadinessSnapshotServiceLike;

  const sessionService = {
    async get() {
      return { slug: "s" };
    },
    async update(
      slug: string,
      _patch: unknown,
      _actor: string,
      accountId: string,
    ) {
      record(accountId);
      return { slug };
    },
    async acquirePlanningLock(
      _slug: string,
      holder: string,
      accountId: string,
    ) {
      record(accountId);
      return { holder, acquiredAt: new Date(0), expiresAt: new Date(0) };
    },
    async releasePlanningLock(
      _slug: string,
      _holder: string,
      accountId: string,
    ) {
      record(accountId);
    },
    ...(opts.accountsForSlug
      ? {
          async accountsForSlug() {
            return opts.accountsForSlug as string[];
          },
        }
      : {}),
  } as unknown as SessionServiceLike;

  const app = createTaskStoreApp({
    taskService: {} as TaskServiceLike,
    tokenService,
    sessionService,
    pullRequestService,
    systemCronService,
    patrolFindingService,
    repoCronRunService,
    coverageSnapshotService,
    readinessSnapshotService,
  });
  return { app, accounts };
}

const send = (
  app: ReturnType<typeof makeApp>["app"],
  method: string,
  path: string,
  body: unknown,
) =>
  app.request(path, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

interface RouteCase {
  name: string;
  method: string;
  path: string;
  body: unknown;
  ok: number;
}

const ROUTES: RouteCase[] = [
  {
    name: "POST /prs/claim",
    method: "POST",
    path: "/prs/claim",
    body: {
      repo: "org/repo-a",
      prNumber: 1,
      commitSha: "abc123",
      claimedBy: "reviewer",
    },
    ok: 201,
  },
  {
    name: "POST /prs/census",
    method: "POST",
    path: "/prs/census",
    body: [{ repo: "org/repo-a", prNumber: 1 }],
    ok: 200,
  },
  {
    name: "POST /system-crons",
    method: "POST",
    path: "/system-crons",
    body: {
      id: "my-cron",
      name: "My cron",
      schedule: "0 * * * *",
      titleTemplate: "t",
      descriptionTemplate: "d",
    },
    ok: 201,
  },
  {
    name: "POST /patrol-findings/batch",
    method: "POST",
    path: "/patrol-findings/batch",
    body: { cronId: "c", repo: "org/repo-a", findings: [] },
    ok: 200,
  },
  {
    name: "POST /cron-runs",
    method: "POST",
    path: "/cron-runs",
    body: {
      cronId: "c",
      repo: "org/repo-a",
      outcome: "ok",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:01:00Z",
      commitSha: "abc123",
      metrics: {},
    },
    ok: 201,
  },
  {
    name: "POST /coverage-snapshots",
    method: "POST",
    path: "/coverage-snapshots",
    body: {
      repo: "org/repo-a",
      branch: "main",
      commitSha: "abc123",
      tool: "lcov",
      linesCovered: 1,
      linesTotal: 2,
    },
    ok: 201,
  },
  {
    name: "POST /readiness-snapshots",
    method: "POST",
    path: "/readiness-snapshots",
    body: {
      repo: "org/repo-a",
      commitSha: "abc123",
      level: 1,
      passing: 1,
      failing: 0,
      checks: [],
      catalogueVersion: "1",
    },
    ok: 201,
  },
  {
    name: "PATCH /sessions/{slug}",
    method: "PATCH",
    path: "/sessions/s",
    body: { homeRepo: "org/new" },
    ok: 200,
  },
  {
    name: "POST /sessions/{slug}/lock",
    method: "POST",
    path: "/sessions/s/lock",
    body: { holder: "planner" },
    ok: 200,
  },
  {
    name: "DELETE /sessions/{slug}/lock",
    method: "DELETE",
    path: "/sessions/s/lock",
    body: { holder: "planner" },
    ok: 200,
  },
];

describe("admin-token writes require an account (account-consistency-7.1)", () => {
  for (const route of ROUTES) {
    it(`${route.name} answers 422 naming accountId without an account`, async () => {
      const { app, accounts } = makeApp();
      const res = await send(app, route.method, route.path, route.body);
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: string; reason: string };
      expect(body.error).toContain("accountId");
      expect(body.reason).toBe("account_required");
      expect(accounts).toEqual([]);
    });

    it(`${route.name} stamps the ?accountId= account`, async () => {
      const { app, accounts } = makeApp();
      const res = await send(
        app,
        route.method,
        `${route.path}?accountId=acct-a`,
        route.body,
      );
      expect(res.status).toBe(route.ok);
      expect(accounts).toEqual(["acct-a"]);
    });
  }

  it.each([
    "/patrol-findings/batch",
    "/cron-runs",
    "/coverage-snapshots",
    "/readiness-snapshots",
  ])("POST %s still accepts the account in the body", async (path) => {
    const route = ROUTES.find((r) => r.path === path) as RouteCase;
    const { app, accounts } = makeApp();
    const res = await send(app, "POST", path, {
      ...(route.body as object),
      accountId: "acct-b",
    });
    expect(res.status).toBe(route.ok);
    expect(accounts).toEqual(["acct-b"]);
  });

  it("PATCH /sessions/{slug} addresses the one account holding the slug", async () => {
    const { app, accounts } = makeApp({ accountsForSlug: ["acct-c"] });
    const res = await send(app, "PATCH", "/sessions/s", { homeRepo: "org/x" });
    expect(res.status).toBe(200);
    expect(accounts).toEqual(["acct-c"]);
  });

  it("PATCH /sessions/{slug} is a 404 when no account holds the slug", async () => {
    const { app, accounts } = makeApp({ accountsForSlug: [] });
    const res = await send(app, "PATCH", "/sessions/s", { homeRepo: "org/x" });
    expect(res.status).toBe(404);
    expect(accounts).toEqual([]);
  });
});
