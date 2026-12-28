/**
 * task-store/src/admin-write-account.integration.test.ts
 *
 * multi-account-3.2 — choosing the account for admin-created work, against a
 * real Postgres DB through the full app (`createTaskStoreApp`) with real
 * admin and agent tokens and a FAKE account lookup injected for every case:
 *
 *   explicit ?accountId= wins · single-account deployment · every repo in one
 *   account · repos spanning accounts (rejected, repos named) · a repo in
 *   several accounts · no match · lookup failure (asks, never default) ·
 *   agent tokens unchanged · system-cron tasks keep their definition's
 *   account · plans and planning documents · admin session lookup by slug.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import type {
  AccountLookup,
  AccountRepoLookupResult,
} from "./account-lookup.ts";
import { createTaskStoreApp } from "./app.ts";
import type { ScopeResolver } from "./auth.ts";
import type { Clock } from "./clock.ts";
import { DocumentService } from "./document-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { SessionPlanService } from "./session-plan-service.ts";
import { SessionService } from "./session-service.ts";
import { SystemCronService } from "./system-cron-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACME_A = "acme-a";
const ACME_B = "acme-b";
const REPO_A = "org/repo-a";
const REPO_A2 = "org/repo-a2";
const REPO_B = "org/repo-b";
const REPO_SHARED = "org/repo-shared";
const REPO_NONE = "org/repo-none";

/** Fake admin lookup: repo → accounts, plus an optional single account. */
type FakeLookup = AccountLookup & { calls: string[][] };

function multiAccountLookup(): FakeLookup {
  const byRepo: Record<string, string[]> = {
    [REPO_A]: [ACME_A],
    [REPO_A2]: [ACME_A],
    [REPO_B]: [ACME_B],
    [REPO_SHARED]: [ACME_A, ACME_B],
  };
  const calls: string[][] = [];
  const fn = async (repos: string[]): Promise<AccountRepoLookupResult> => {
    calls.push(repos);
    return {
      repos: repos.map((repo) => ({ repo, accountIds: byRepo[repo] ?? [] })),
      singleAccount: false,
      singleAccountId: null,
    };
  };
  return Object.assign(fn, { calls });
}

function singleAccountLookup(id: string): FakeLookup {
  const calls: string[][] = [];
  const fn = async (repos: string[]): Promise<AccountRepoLookupResult> => {
    calls.push(repos);
    return {
      repos: repos.map((repo) => ({ repo, accountIds: [] })),
      singleAccount: true,
      singleAccountId: id,
    };
  };
  return Object.assign(fn, { calls });
}

function failingLookup(): FakeLookup {
  const calls: string[][] = [];
  const fn = async (repos: string[]): Promise<AccountRepoLookupResult> => {
    calls.push(repos);
    throw new Error("admin service unreachable");
  };
  return Object.assign(fn, { calls });
}

const clock: Clock = { now: () => new Date("2026-11-20T12:00:00Z") };

describeOrSkip("admin-created work account choice (integration)", () => {
  let prisma: PrismaClient;
  const tokens = { admin: "", agentB: "" };

  const scopeResolver: ScopeResolver = async () => ({
    repos: [REPO_A, REPO_B],
    accountId: ACME_B,
  });

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.taskToken.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
    const tokenService = new TaskTokenService(prisma);
    tokens.admin = (
      await tokenService.create(SYSTEM_PRINCIPAL, "admin")
    ).rawToken;
    tokens.agentB = (
      await tokenService.create(SYSTEM_PRINCIPAL, "b", "agent-b")
    ).rawToken;
  });

  afterEach(async () => {
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
    await prisma.$disconnect();
  });

  function appWith(accountLookup: AccountLookup | undefined) {
    const taskService = new TaskService(prisma, clock);
    const documentService = new DocumentService(prisma);
    return createTaskStoreApp({
      taskService,
      tokenService: new TaskTokenService(prisma),
      sessionService: new SessionService(prisma, clock),
      sessionPlanService: new SessionPlanService(
        prisma,
        taskService,
        documentService,
        clock,
      ),
      documentService,
      systemCronService: new SystemCronService(prisma, clock),
      scopeResolver,
      accountLookup,
    });
  }

  type App = ReturnType<typeof appWith>;

  const send = (
    app: App,
    method: string,
    path: string,
    body?: unknown,
    token = tokens.admin,
  ) =>
    app.request(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const task = (id: string, repo: string | null) => ({
    id,
    title: `task ${id}`,
    status: "pending",
    repo,
  });

  const accountOf = async (id: string) =>
    (await prisma.task.findUnique({ where: { id } }))?.accountId;

  // ─── POST /tasks ──────────────────────────────────────────────────────────

  it("explicit ?accountId= wins without calling the lookup", async () => {
    const lookup = multiAccountLookup();
    const res = await send(
      appWith(lookup),
      "POST",
      `/tasks?accountId=${ACME_B}`,
      task("T-1", REPO_A),
    );
    expect(res.status).toBe(201);
    expect(await accountOf("T-1")).toBe(ACME_B);
    expect(lookup.calls).toEqual([]);
  });

  it("a single-account deployment uses its only account", async () => {
    const res = await send(
      appWith(singleAccountLookup(ACME_A)),
      "POST",
      "/tasks",
      task("T-1", REPO_NONE),
    );
    expect(res.status).toBe(201);
    expect(await accountOf("T-1")).toBe(ACME_A);
  });

  it("a repo in exactly one account lands there", async () => {
    const lookup = multiAccountLookup();
    const res = await send(
      appWith(lookup),
      "POST",
      "/tasks",
      task("T-1", REPO_B),
    );
    expect(res.status).toBe(201);
    expect(await accountOf("T-1")).toBe(ACME_B);
    expect(lookup.calls).toEqual([[REPO_B]]);
  });

  it("a repo in several accounts is a 422 listing them; nothing is written", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/tasks",
      task("T-1", REPO_SHARED),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reason).toBe("multiple_accounts");
    expect(body.accountIds).toEqual([ACME_A, ACME_B]);
    expect(String(body.error)).toContain(REPO_SHARED);
    expect(await accountOf("T-1")).toBeUndefined();
  });

  it("a repo in no account is a 422 naming it", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/tasks",
      task("T-1", REPO_NONE),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reason).toBe("no_account");
    expect(String(body.error)).toContain(REPO_NONE);
    expect(await accountOf("T-1")).toBeUndefined();
  });

  it("a failed lookup asks (503) and never writes to the default account", async () => {
    const res = await send(
      appWith(failingLookup()),
      "POST",
      "/tasks",
      task("T-1", REPO_A),
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reason).toBe("lookup_failed");
    expect(String(body.error)).toContain("accountId");
    expect(await prisma.task.count()).toBe(0);
  });

  it("agent tokens keep their own account and never call the lookup", async () => {
    const lookup = failingLookup();
    const res = await send(
      appWith(lookup),
      "POST",
      "/tasks",
      task("T-1", REPO_A),
      tokens.agentB,
    );
    expect(res.status).toBe(201);
    expect(await accountOf("T-1")).toBe(ACME_B);
    expect(lookup.calls).toEqual([]);
  });

  // ─── POST /tasks/bulk ─────────────────────────────────────────────────────

  it("bulk: every repo in one account lands there (repo-less tasks ignored)", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/tasks/bulk",
      [task("T-1", REPO_A), task("T-2", REPO_A2), task("T-3", null)],
    );
    expect(res.status).toBe(200);
    for (const id of ["T-1", "T-2", "T-3"]) {
      expect(await accountOf(id)).toBe(ACME_A);
    }
  });

  it("bulk: repos spanning accounts are rejected naming the repos", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/tasks/bulk",
      [task("T-1", REPO_A), task("T-2", REPO_B)],
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as {
      error: string;
      reason: string;
      repos: { repo: string; accountIds: string[] }[];
    };
    expect(body.reason).toBe("multiple_accounts");
    expect(body.error).toContain(REPO_A);
    expect(body.error).toContain(REPO_B);
    expect(body.repos).toEqual([
      { repo: REPO_A, accountIds: [ACME_A] },
      { repo: REPO_B, accountIds: [ACME_B] },
    ]);
    expect(await prisma.task.count()).toBe(0);
  });

  // ─── POST /sessions/:slug/plan ────────────────────────────────────────────

  const planBody = (tasks: unknown[], repos: string[]) => ({
    plan: { repo: REPO_A, path: "planning/s/PLAN.md", repos },
    tasks,
    specs: [],
  });

  it("plan: lands in the one account of its home, target and task repos", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/sessions/s-one/plan",
      planBody([task("S-1.1", REPO_A2)], [REPO_A2]),
    );
    expect(res.status).toBe(200);
    expect(await accountOf("S-1.1")).toBe(ACME_A);
    const doc = await prisma.planDocument.findFirst({
      where: { session: "s-one" },
    });
    expect(doc?.accountId).toBe(ACME_A);
  });

  it("plan: a multi-repo plan spanning accounts is rejected naming the repos", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/sessions/s-two/plan",
      planBody([task("S-1.1", REPO_A)], [REPO_A, REPO_B]),
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; accountIds: string[] };
    expect(body.error).toContain(REPO_B);
    expect(body.accountIds).toEqual([ACME_A, ACME_B]);
    expect(await prisma.task.count()).toBe(0);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  it("plan: explicit ?accountId= wins over spanning repos", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      `/sessions/s-two/plan?accountId=${ACME_B}`,
      planBody([task("S-1.1", REPO_A)], [REPO_A, REPO_B]),
    );
    expect(res.status).toBe(200);
    expect(await accountOf("S-1.1")).toBe(ACME_B);
  });

  // ─── POST /documents ──────────────────────────────────────────────────────

  const docBody = (repo: string, repos: string[] = []) => ({
    session: "s-doc",
    kind: "spec",
    number: 1,
    repo,
    repos,
    path: "planning/s-doc/SPEC-0001.md",
  });

  it("documents: land in the one account of the home and target repos", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/documents",
      docBody(REPO_B),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { accountId: string }).accountId).toBe(
      ACME_B,
    );
  });

  it("documents: target repos spanning accounts are rejected", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "POST",
      "/documents",
      docBody(REPO_A, [REPO_B]),
    );
    expect(res.status).toBe(422);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  it("documents: a failed lookup asks (503)", async () => {
    const res = await send(
      appWith(failingLookup()),
      "POST",
      "/documents",
      docBody(REPO_A),
    );
    expect(res.status).toBe(503);
    expect(await prisma.planDocument.count()).toBe(0);
  });

  // ─── System crons ─────────────────────────────────────────────────────────

  it("system-cron tasks keep their definition's account", async () => {
    const lookup = failingLookup();
    await prisma.systemCronDefinition.create({
      data: {
        id: "audit",
        accountId: ACME_B,
        name: "Audit",
        schedule: "0 9 * * *",
        timezone: "UTC",
        enabled: true,
        titleTemplate: "Audit {repo}",
        descriptionTemplate: "Audit {repo}.",
      },
    });
    const res = await send(
      appWith(lookup),
      "POST",
      `/system-crons/audit/fire?accountId=${ACME_B}`,
      {
        scheduledFor: "2026-11-20T09:00:00Z",
        repos: [REPO_A],
      },
    );
    expect(res.status).toBe(201);
    const created = await prisma.task.findMany();
    expect(created.map((t) => t.accountId)).toEqual([ACME_B]);
    expect(lookup.calls).toEqual([]);
  });

  // ─── Admin session lookup by slug ─────────────────────────────────────────

  it("an admin opens a session without its account when one account has the slug", async () => {
    await prisma.session.create({ data: { slug: "s-x", accountId: ACME_B } });
    const app = appWith(multiAccountLookup());
    const got = await send(app, "GET", "/sessions/s-x");
    expect(got.status).toBe(200);
    expect(((await got.json()) as { accountId: string }).accountId).toBe(
      ACME_B,
    );
    const lock = await send(app, "POST", "/sessions/s-x/lock", {});
    expect(lock.status).toBe(200);
  });

  it("an admin session lookup is a 422 listing accounts when several have the slug", async () => {
    await prisma.session.create({ data: { slug: "s-x", accountId: ACME_A } });
    await prisma.session.create({ data: { slug: "s-x", accountId: ACME_B } });
    const app = appWith(multiAccountLookup());
    const res = await send(app, "GET", "/sessions/s-x");
    expect(res.status).toBe(422);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.reason).toBe("session_in_several_accounts");
    expect(body.accountIds).toEqual([ACME_A, ACME_B]);
    const named = await send(app, "GET", `/sessions/s-x?accountId=${ACME_A}`);
    expect(named.status).toBe(200);
  });

  it("an unknown slug is still a 404", async () => {
    const res = await send(
      appWith(multiAccountLookup()),
      "GET",
      "/sessions/missing",
    );
    expect(res.status).toBe(404);
  });
});
