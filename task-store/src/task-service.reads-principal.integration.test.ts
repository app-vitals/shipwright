/**
 * TaskService list / listReady / listBlocked / distinct take a required
 * Principal and derive the agent, repo-pool and account scope themselves
 * (service-layer-consolidation 22.1). Real Postgres; skipped without
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const OTHER_ACCOUNT = "acct-other";

/** Agent token with no repo scope: assignee-only visibility. */
const agentNoRepos: Principal = {
  agentId: "agent-a",
  repos: [],
  accountId: DEFAULT_ACCOUNT_ID,
};
/** Repo-scoped agent: assignee OR repo pool. */
const agentRepos: Principal = {
  agentId: "agent-a",
  repos: ["org/pool"],
  accountId: DEFAULT_ACCOUNT_ID,
};
const admin: Principal = TEST_PRINCIPAL;

describeOrSkip("TaskService reads take a Principal (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    // mine: assigned to agent-a (outside the pool repo)
    await seed({
      id: "mine",
      assignee: "agent-a",
      repo: "org/own",
      session: "s1",
    });
    // pool: unassigned task in the pool repo
    await seed({ id: "pool", assignee: null, repo: "org/pool", session: "s2" });
    // pool-other: assigned to someone else, in the pool repo
    await seed({ id: "pool-other", assignee: "agent-b", repo: "org/pool" });
    // theirs: someone else's task outside the pool
    await seed({
      id: "theirs",
      assignee: "agent-b",
      repo: "org/elsewhere",
      session: "s3",
    });
    // blocked variants of the same shapes
    await seed({
      id: "b-mine",
      assignee: "agent-a",
      repo: "org/own",
      status: "blocked",
    });
    await seed({
      id: "b-pool",
      assignee: null,
      repo: "org/pool",
      status: "blocked",
    });
    await seed({
      id: "b-theirs",
      assignee: "agent-b",
      repo: "org/elsewhere",
      status: "blocked",
    });
    // another account's task, visible to nobody scoped to the default account
    await seed({
      id: "other-acct",
      accountId: OTHER_ACCOUNT,
      assignee: "agent-a",
      repo: "org/pool",
      session: "s-other",
    });
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // Strictly increasing createdAt per seeded row: listBlocked orders by
  // createdAt, so ties would make the asc/desc reversal assertion flaky.
  let seedSeq = 0;
  const seed = (data: Record<string, unknown>) =>
    prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "t",
        status: "pending",
        createdAt: new Date(Date.UTC(2026, 0, 1) + seedSeq++ * 1000),
        ...data,
      } as never,
    });

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();

  describe("list", () => {
    it("agent without repos: assignee only, own id beats a caller assignee, account-scoped", async () => {
      const page = await service.list(agentNoRepos);
      expect(ids(page.tasks)).toEqual(["b-mine", "mine"]);
      const spoof = await service.list(agentNoRepos, { assignee: "agent-b" });
      expect(ids(spoof.tasks)).toEqual(["b-mine", "mine"]);
    });

    it("repo-scoped agent: assignee OR repo pool; caller assignee narrows", async () => {
      const page = await service.list(agentRepos);
      expect(ids(page.tasks)).toEqual([
        "b-mine",
        "b-pool",
        "mine",
        "pool",
        "pool-other",
      ]);
      const narrowed = await service.list(agentRepos, { assignee: "agent-b" });
      expect(ids(narrowed.tasks)).toEqual(["pool-other"]);
    });

    it("admin: unrestricted, honors the caller assignee, account narrows", async () => {
      const all = await service.list(admin);
      expect(all.total).toBe(8);
      const byAssignee = await service.list(admin, { assignee: "agent-b" });
      expect(ids(byAssignee.tasks)).toEqual([
        "b-theirs",
        "pool-other",
        "theirs",
      ]);
      const acct = await service.list(
        testPrincipal({ accountId: OTHER_ACCOUNT }),
      );
      expect(ids(acct.tasks)).toEqual(["other-acct"]);
    });

    it("scope is admin-only: non-admin principals get a 400, admin is allowed", async () => {
      const scope = { agentIds: ["agent-b"], repos: [] };
      for (const p of [agentNoRepos, agentRepos]) {
        const err = await service.list(p, { scope }).catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestError);
        expect((err as Error).message).toBe(
          "scopeAgentIds/scopeRepos are admin-token only",
        );
      }
      const ok = await service.list(admin, { scope });
      expect(ids(ok.tasks)).toEqual(["b-theirs", "pool-other", "theirs"]);
    });
  });

  describe("listReady", () => {
    it("agent without repos: only tasks assigned to it", async () => {
      expect(ids(await service.listReady(agentNoRepos))).toEqual(["mine"]);
      // a caller-supplied assignee filter is dropped for an agent without repos
      expect(
        ids(await service.listReady(agentNoRepos, { assignee: "agent-b" })),
      ).toEqual(["mine"]);
    });

    it("repo-scoped agent: assigned OR unassigned pool tasks in its repos", async () => {
      expect(ids(await service.listReady(agentRepos))).toEqual([
        "mine",
        "pool",
      ]);
      expect(
        ids(await service.listReady(agentRepos, { assignee: "agent-a" })),
      ).toEqual(["mine"]);
    });

    it("admin: every ready task in every account; assignee filter applies", async () => {
      expect(ids(await service.listReady(admin))).toEqual([
        "mine",
        "other-acct",
        "pool",
        "pool-other",
        "theirs",
      ]);
      expect(
        ids(await service.listReady(admin, { assignee: "agent-b" })),
      ).toEqual(["pool-other", "theirs"]);
      expect(
        ids(
          await service.listReady(testPrincipal({ accountId: OTHER_ACCOUNT })),
        ),
      ).toEqual(["other-acct"]);
    });
  });

  describe("listBlocked", () => {
    it("agent without repos: only its own blocked tasks", async () => {
      expect(ids(await service.listBlocked(agentNoRepos))).toEqual(["b-mine"]);
      expect(
        ids(
          await service.listBlocked(agentNoRepos, undefined, {
            assignee: "agent-b",
          }),
        ),
      ).toEqual(["b-mine"]);
    });

    it("repo-scoped agent: own blocked tasks plus blocked tasks in its repo pool", async () => {
      expect(ids(await service.listBlocked(agentRepos))).toEqual([
        "b-mine",
        "b-pool",
      ]);
    });

    it("admin: all blocked tasks; sort and account narrowing apply", async () => {
      expect(ids(await service.listBlocked(admin))).toEqual([
        "b-mine",
        "b-pool",
        "b-theirs",
      ]);
      const desc = await service.listBlocked(admin, "desc");
      const asc = await service.listBlocked(admin, "asc");
      expect(desc.map((t) => t.id)).toEqual(asc.map((t) => t.id).reverse());
      expect(
        await service.listBlocked(testPrincipal({ accountId: OTHER_ACCOUNT })),
      ).toEqual([]);
    });
  });

  describe("distinct", () => {
    it("agent without repos: only sessions/repos of its own tasks", async () => {
      const d = await service.distinct(agentNoRepos);
      expect(d.sessions).toEqual(["s1"]);
      expect(d.repos).toEqual(["org/own"]);
      expect(d.orgs).toEqual(["org"]);
    });

    it("repo-scoped agent: own tasks plus the repo pool, account-scoped", async () => {
      const d = await service.distinct(agentRepos);
      expect(d.sessions).toEqual(["s1", "s2"]);
      expect(d.repos).toEqual(["org/own", "org/pool"]);
    });

    it("admin: everything, narrowed only by account", async () => {
      const all = await service.distinct(admin);
      expect(all.sessions).toEqual(["s-other", "s1", "s2", "s3"]);
      const other = await service.distinct(
        testPrincipal({ accountId: OTHER_ACCOUNT }),
      );
      expect(other.sessions).toEqual(["s-other"]);
    });
  });

  describe("agent with no account (accountId '')", () => {
    // An agent token whose account resolved to null gets the "" sentinel
    // (NO_ACCESS_ACCOUNT_ID). It must match no rows, never fall back to
    // unrestricted, even with a repo pool and assignee matches seeded.
    const noAccount: Principal = {
      agentId: "agent-a",
      repos: ["org/pool"],
      accountId: "",
    };

    it("list, listReady, listBlocked and distinct all return nothing", async () => {
      const page = await service.list(noAccount);
      expect(page.tasks).toEqual([]);
      expect(page.total).toBe(0);
      expect(await service.listReady(noAccount)).toEqual([]);
      expect(await service.listBlocked(noAccount)).toEqual([]);
      const d = await service.distinct(noAccount);
      expect(d.sessions).toEqual([]);
      expect(d.repos).toEqual([]);
      expect(d.orgs).toEqual([]);
    });
  });
});
