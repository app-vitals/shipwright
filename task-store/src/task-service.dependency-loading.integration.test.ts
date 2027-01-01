/**
 * listBlocked/listReady dependency resolution when only open tasks and the
 * tasks they depend on are loaded. Real Postgres; skipped without
 * DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Principal } from "./access-policy.ts";
import {
  BLOCKED_SUMMARY_TASK_COLUMNS,
  BlockedSummaryService,
} from "./blocked-summary-service.ts";
import { FixedClock } from "./clock.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const OTHER_ACCOUNT = "acct-other";
const NOW = new Date("2026-06-01T00:00:00.000Z");
const STAMP = "2026-01-01T00:00:00.000Z";

const admin: Principal = TEST_PRINCIPAL;
const defaultAgent: Principal = {
  agentId: "agent-a",
  repos: [],
  accountId: DEFAULT_ACCOUNT_ID,
};
const repoAgent: Principal = { ...defaultAgent, repos: ["org/pool"] };
const accountOnly: Principal = {
  ...TEST_PRINCIPAL,
  accountId: DEFAULT_ACCOUNT_ID,
};

describeOrSkip("TaskService dependency resolution (integration)", () => {
  let prisma: PrismaClient;
  let service: TaskService;
  let seedSeq = 0;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new TaskService(prisma, FixedClock(NOW));
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    seedSeq = 0;
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // Strictly increasing createdAt so result order is fully determined.
  const seed = (id: string, data: Record<string, unknown> = {}) =>
    prisma.task.create({
      data: {
        id,
        accountId: DEFAULT_ACCOUNT_ID,
        title: id,
        status: "pending",
        createdAt: new Date(Date.UTC(2026, 0, 1) + seedSeq++ * 1000),
        ...data,
      } as never,
    });

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  const blockedMap = async (principal: Principal) =>
    Object.fromEntries(
      (await service.listBlocked(principal)).map((t) => [t.id, t.blockedBy]),
    );

  const dependency = (id: string, status: string) => ({
    type: "dependency" as const,
    id,
    status,
  });

  it("treats a dependency on each closed status as satisfied", async () => {
    const closed = ["merged", "done", "deployed", "released", "cancelled"];
    for (const status of closed) await seed(`dep-${status}`, { status });
    for (const status of closed) {
      await seed(`on-${status}`, { dependencies: [`dep-${status}`] });
    }

    expect(await service.listBlocked(admin)).toEqual([]);
    expect(ids(await service.listReady(admin))).toEqual(
      closed.map((s) => `on-${s}`),
    );
  });

  it("judges @released/@deployed gates on closed dependencies", async () => {
    await seed("bare", { status: "merged" });
    await seed("released", { status: "merged", releasedAt: STAMP });
    await seed("deployed", { status: "merged", deployedAt: STAMP });
    await seed("cancelled", { status: "cancelled" });
    await seed("need-released", { dependencies: ["bare@released"] });
    await seed("need-deployed", { dependencies: ["released@deployed"] });
    await seed("need-released-cancel", {
      dependencies: ["cancelled@released"],
    });
    await seed("got-released", { dependencies: ["released@released"] });
    await seed("got-deployed", { dependencies: ["deployed@deployed"] });

    expect(await blockedMap(admin)).toEqual({
      "need-released": [dependency("bare", "merged")],
      "need-deployed": [dependency("released", "merged")],
    });
    expect(ids(await service.listReady(admin))).toEqual([
      "need-released-cancel",
      "got-released",
      "got-deployed",
    ]);
  });

  it("reports a missing dependency as unknown, flagged or not", async () => {
    await seed("plain", { dependencies: ["nope"] });
    await seed("flagged", { dependencies: ["nope@deployed"] });

    expect(await blockedMap(admin)).toEqual({
      plain: [dependency("nope", "unknown")],
      flagged: [dependency("nope", "unknown")],
    });
    expect(await service.listReady(admin)).toEqual([]);
  });

  it("keeps same-branch bundle mates satisfied and exclusive", async () => {
    const bundle = { repo: "org/pool", branch: "feat/bundle" };
    await seed("mate-open", { ...bundle, status: "pr_open" });
    await seed("mate-approved", { ...bundle, status: "approved" });
    await seed("follower", {
      ...bundle,
      dependencies: ["mate-open", "mate-approved"],
    });
    await seed("elsewhere", {
      repo: "org/pool",
      branch: "feat/other",
      dependencies: ["mate-open"],
    });
    const busy = { repo: "org/pool", branch: "feat/busy" };
    await seed("running", {
      ...busy,
      status: "in_progress",
      claimedAt: NOW.toISOString(),
    });
    await seed("behind-running", busy);

    expect(await blockedMap(admin)).toEqual({
      elsewhere: [dependency("mate-open", "pr_open")],
    });
    expect(ids(await service.listReady(admin))).toEqual(["follower"]);
  });

  it("never resolves a dependency across accounts", async () => {
    await seed("foreign-done", { accountId: OTHER_ACCOUNT, status: "done" });
    await seed("foreign-open", { accountId: OTHER_ACCOUNT });
    await seed("mine", { dependencies: ["foreign-done"] });
    await seed("mine-2", { dependencies: ["foreign-open"] });
    await seed("theirs", {
      accountId: OTHER_ACCOUNT,
      dependencies: ["foreign-done"],
    });
    const unknown = {
      mine: [dependency("foreign-done", "unknown")],
      "mine-2": [dependency("foreign-open", "unknown")],
    };

    expect(await blockedMap(accountOnly)).toEqual(unknown);
    expect(await blockedMap(admin)).toEqual(unknown);
    expect(ids(await service.listReady(accountOnly))).toEqual([]);
    expect(ids(await service.listReady(admin))).toEqual([
      "foreign-open",
      "theirs",
    ]);
  });

  it("applies agent scope and filters while resolving out-of-scope dependencies", async () => {
    const other = { assignee: "agent-b", repo: "org/elsewhere" };
    await seed("closed-dep", { ...other, status: "done" });
    await seed("open-dep", { ...other });
    await seed("mine-ready", {
      assignee: "agent-a",
      repo: "org/own",
      dependencies: ["closed-dep"],
    });
    await seed("mine-blocked", {
      assignee: "agent-a",
      repo: "org/own",
      dependencies: ["open-dep"],
    });
    await seed("pool-ready", {
      repo: "org/pool",
      dependencies: ["closed-dep"],
    });
    await seed("pool-blocked", {
      repo: "org/pool",
      dependencies: ["open-dep"],
    });
    // Closed and in scope: never a result.
    await seed("mine-closed", {
      assignee: "agent-a",
      status: "done",
      hitl: true,
    });

    expect(ids(await service.listReady(defaultAgent))).toEqual(["mine-ready"]);
    expect(ids(await service.listBlocked(defaultAgent))).toEqual([
      "mine-blocked",
    ]);
    expect(ids(await service.listReady(repoAgent))).toEqual([
      "mine-ready",
      "pool-ready",
    ]);
    expect(ids(await service.listBlocked(repoAgent))).toEqual([
      "mine-blocked",
      "pool-blocked",
    ]);
    const filter = { repo: "org/pool" };
    expect(ids(await service.listReady(admin, filter))).toEqual(["pool-ready"]);
    expect(ids(await service.listBlocked(admin, undefined, filter))).toEqual([
      "pool-blocked",
    ]);
  });

  it("keeps createdAt order in both directions", async () => {
    await seed("first", { dependencies: ["late-closed"] });
    await seed("second", { dependencies: ["nope"] });
    await seed("late-closed", { status: "done" });
    await seed("third", { status: "blocked" });
    await seed("fourth", { dependencies: ["late-closed"] });

    expect(ids(await service.listBlocked(admin))).toEqual(["second", "third"]);
    expect(ids(await service.listBlocked(admin, "desc"))).toEqual([
      "third",
      "second",
    ]);
    expect(ids(await service.listReady(admin))).toEqual(["first", "fourth"]);
  });

  it("resolves dependencies under the blocked-summary column projection", async () => {
    await seed("shipped", { status: "merged", releasedAt: STAMP });
    await seed("bare", { status: "merged" });
    await seed("ok", { dependencies: ["shipped@released"] });
    await seed("stuck", { dependencies: ["bare@released"] });
    const select = Object.fromEntries(
      BLOCKED_SUMMARY_TASK_COLUMNS.map((c) => [c, true]),
    );

    const rows = await service.listBlocked(admin, "asc", undefined, select);

    expect(rows.map((t) => [t.id, t.blockedBy])).toEqual([
      ["stuck", [dependency("bare", "merged")]],
    ]);
    // The projection reaches the service that asks for it.
    const summary = new BlockedSummaryService(prisma, service, {
      list: async () => ({ prs: [], total: 0, limit: 500, nextCursor: null }),
    });
    expect((await summary.summary(admin, {})).totals.waiting).toBe(1);
  });
});
