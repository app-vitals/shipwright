/**
 * task-store/src/blocked-summary-service.integration.test.ts
 *
 * BlockedSummaryService over the REAL TaskService and PullRequestService and
 * a real Postgres DB:
 *   - tasks and PRs group by reason code, session and repo with counts
 *   - a PR blocked only through a listed task is counted once, under the task
 *   - a PR blocked on its own takes its block time from its open episode
 *   - the Principal's account and repos scope every row
 *   - a cursor walk returns every item exactly once
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import {
  type BlockedSummaryResult,
  BlockedSummaryService,
} from "./blocked-summary-service.ts";
import { parseFields } from "./lib/fields-projection.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { TASK_FIELDS_SPEC } from "./routes/tasks.ts";
import { TaskService } from "./task-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_IN = "org/bs-in";
const REPO_OUT = "org/bs-out";
const ACCT_A = "acct-bs-a";
const ACCT_B = "acct-bs-b";

const agentA: Principal = {
  agentId: "agent-bs",
  repos: [REPO_IN],
  accountId: ACCT_A,
};

describeOrSkip("BlockedSummaryService (integration)", () => {
  let prisma: PrismaClient;
  let service: BlockedSummaryService;

  const keyed = (r: BlockedSummaryResult) =>
    Object.fromEntries(r.byReasonCode.map((g) => [g.key, g.count]));

  // One client for the file: a client per test would leave its pool open until
  // the run ends and exhaust the server's connection limit.
  beforeAll(() => {
    prisma = createPrismaClient(TEST_DB as string);
  });

  beforeEach(async () => {
    await prisma.blockEpisode.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    const prs = new PullRequestService(prisma);
    service = new BlockedSummaryService(prisma, new TaskService(prisma), prs);

    const mkTask = (
      id: string,
      accountId: string,
      repo: string,
      over: Record<string, unknown> = {},
    ) =>
      prisma.task.create({
        data: {
          id,
          accountId,
          title: id,
          status: "blocked",
          repo,
          session: "sess-1",
          blockedReason: "r",
          blockedReasonCode: "needs_human",
          blockedAt: "2026-12-01T00:00:00.000Z",
          ...over,
        } as never,
      });
    const mkPr = (
      accountId: string,
      repo: string,
      prNumber: number,
      over: Record<string, unknown> = {},
    ) =>
      prisma.pullRequest.create({
        data: { accountId, repo, prNumber, ...over } as never,
      });

    await mkTask("bs-t1", ACCT_A, REPO_IN, { pr: 11 });
    await mkTask("bs-t2", ACCT_A, REPO_IN, {
      session: "sess-2",
      blockedReasonCode: "ci_failed",
      blockedAt: "2026-12-02T00:00:00.000Z",
    });
    await mkTask("bs-t-out-repo", ACCT_A, REPO_OUT);
    await mkTask("bs-t-other-acct", ACCT_B, REPO_IN);
    // Linked to the own-blocked PR below; open, so not itself listed.
    await mkTask("bs-t3", ACCT_A, REPO_IN, {
      status: "pr_open",
      session: "sess-3",
      pr: 5,
      blockedReason: null,
      blockedReasonCode: null,
      blockedAt: null,
    });

    const own = await mkPr(ACCT_A, REPO_IN, 5, {
      blocked: true,
      blockedReason: "ci red",
      blockedAt: "2026-11-01T00:00:00.000Z",
    });
    await prisma.blockEpisode.create({
      data: {
        accountId: ACCT_A,
        subjectKind: "pull_request",
        subjectId: own.id,
        repo: REPO_IN,
        reasonCode: "main_red",
        resolver: "automation",
        hitl: false,
        startTime: new Date("2026-11-15T00:00:00.000Z"),
      },
    });
    // Closed episode that started earlier: must not win over the open one.
    await prisma.blockEpisode.create({
      data: {
        accountId: ACCT_A,
        subjectKind: "pull_request",
        subjectId: own.id,
        repo: REPO_IN,
        reasonCode: "ci_flaky",
        resolver: "automation",
        hitl: false,
        startTime: new Date("2026-10-01T00:00:00.000Z"),
        endTime: new Date("2026-10-02T00:00:00.000Z"),
      },
    });
    await mkPr(ACCT_A, REPO_IN, 11); // blocked only through bs-t1
    await mkPr(ACCT_A, REPO_IN, 9, { blocked: true, blockedReason: "x" });
    await mkPr(ACCT_A, REPO_OUT, 5, { blocked: true });
    await mkPr(ACCT_B, REPO_IN, 5, { blocked: true });
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("groups blocked tasks and PRs with counts, nothing capped", async () => {
    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      {},
    );
    // t1, t2 and bs-t-out-repo; PRs 5 (own), 9 (own), out-repo 5; PR 11 is
    // counted once, under bs-t1.
    expect(r.totals).toMatchObject({ tasks: 3, prs: 3 });
    expect(r.items.some((i) => i.kind === "pr" && i.prNumber === 11)).toBe(
      false,
    );
    expect(keyed(r).main_red).toBe(1);
    expect(keyed(r).ci_failed).toBe(1);
    const sess = Object.fromEntries(r.bySession.map((g) => [g.key, g.count]));
    expect(sess["sess-3"]).toBe(1); // PR 5 takes its linked task's session
    expect(sess["(no session)"]).toBe(2);
    const repos = Object.fromEntries(r.byRepo.map((g) => [g.key, g.count]));
    expect(repos[REPO_IN]).toBe(4);
    expect(repos[REPO_OUT]).toBe(2);
  });

  it("links a PR to its blocked task over a newer open task", async () => {
    // PR 11 already links to the blocked bs-t1; add a newer open task on the
    // same PR. Tasks are read newest first, so the open one is seen first and
    // the blocked one must still win the link.
    await prisma.task.create({
      data: {
        id: "bs-t4",
        accountId: ACCT_A,
        title: "bs-t4",
        status: "pr_open",
        repo: REPO_IN,
        session: "sess-4",
        pr: 11,
        createdAt: new Date(Date.now() + 60_000),
      } as never,
    });
    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      {},
    );
    expect(r.totals).toMatchObject({ tasks: 3, prs: 3 });
    expect(r.items.some((i) => i.kind === "pr" && i.prNumber === 11)).toBe(
      false,
    );
    expect(r.items.find((i) => i.id === "bs-t1")).toMatchObject({
      kind: "task",
      prNumber: 11,
    });
    expect(r.bySession.some((g) => g.key === "sess-4")).toBe(false);
  });

  it("dates a PR blocked on its own from its open block episode", async () => {
    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      { repo: REPO_IN },
    );
    const pr = r.items.find((i) => i.kind === "pr" && i.prNumber === 5);
    expect(pr?.blockedVia).toBe("pr");
    expect(pr?.blockedAt).toBe("2026-11-15T00:00:00.000Z");
    expect(pr?.blockedReasonCode).toBe("main_red");
  });

  it("scopes an agent Principal to its account and repos", async () => {
    const r = await service.summary(agentA, {});
    expect(r.byRepo.map((g) => g.key)).toEqual([REPO_IN]);
    expect(r.items.map((i) => i.id)).not.toContain("bs-t-out-repo");
    expect(r.items.map((i) => i.id)).not.toContain("bs-t-other-acct");
    const none = await service.summary(
      { agentId: "a", repos: [], accountId: "" },
      {},
    );
    expect(none.totals).toMatchObject({ tasks: 0, prs: 0 });
  });

  it("pages items by cursor and returns each exactly once", async () => {
    const principal = { ...SYSTEM_PRINCIPAL, accountId: ACCT_A };
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await service.summary(principal, { limit: 2, cursor });
      expect(page.totals).toMatchObject({ tasks: 3, prs: 3 });
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor !== undefined && pages < 20);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
  });

  it("filters by session", async () => {
    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      { session: "sess-2" },
    );
    expect(r.items.filter((i) => i.kind === "task").map((i) => i.id)).toEqual([
      "bs-t2",
    ]);
  });

  it("filters PRs by session too, through their linked task", async () => {
    // Only PR 5 (REPO_IN) links to a sess-3 task; bs-t3 itself is open, so
    // the session has no blocked task. PR 9 and the out-repo PR 5 must not be
    // listed (and so not labelled sess-3).
    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      { session: "sess-3" },
    );
    expect(r.totals).toMatchObject({ tasks: 0, prs: 1 });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({
      kind: "pr",
      prNumber: 5,
      repo: REPO_IN,
      session: "sess-3",
    });
  });

  it("walks a cursor over PRs with no block time, each exactly once", async () => {
    const REPO_NULL = "org/bs-null";
    for (const n of [21, 22, 23, 24]) {
      await prisma.pullRequest.create({
        data: {
          accountId: ACCT_A,
          repo: REPO_NULL,
          prNumber: n,
          blocked: true,
        } as never,
      });
    }
    const principal = { ...SYSTEM_PRINCIPAL, accountId: ACCT_A };
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let totals = { tasks: -1, prs: -1 } as BlockedSummaryResult["totals"];
    do {
      const page = await service.summary(principal, {
        repo: REPO_NULL,
        limit: 1,
        cursor,
      });
      totals = page.totals;
      expect(page.items.every((i) => i.blockedAt === null)).toBe(true);
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor !== undefined && pages < 20);
    expect(totals).toMatchObject({ tasks: 0, prs: 4 });
    expect(seen).toHaveLength(totals.tasks + totals.prs);
    expect(new Set(seen).size).toBe(seen.length);
  });

  describe("repo[] and owner", () => {
    const principal = { ...SYSTEM_PRINCIPAL, accountId: ACCT_A };
    const OWNER = "principal-bs-owner";

    it("merges several repos into one sorted result", async () => {
      const r = await service.summary(principal, {
        repo: [REPO_IN, REPO_OUT],
      });
      const solo = await service.summary(principal, {});
      expect(r.totals).toEqual(solo.totals);
      expect(r.byRepo.map((g) => g.key).sort()).toEqual([REPO_IN, REPO_OUT]);
      const times = r.items.map((i) => i.blockedAt ?? "~");
      expect(times).toEqual([...times].sort());
      const one = await service.summary(principal, { repo: [REPO_OUT] });
      expect(one.byRepo.map((g) => g.key)).toEqual([REPO_OUT]);
    });

    it("keeps a single-string repo working", async () => {
      const a = await service.summary(principal, { repo: REPO_IN });
      const b = await service.summary(principal, { repo: [REPO_IN] });
      expect(a).toEqual(b);
    });

    it("filters by owner through the session, for tasks and linked PRs", async () => {
      await prisma.session.deleteMany({ where: { accountId: ACCT_A } });
      await prisma.session.createMany({
        data: ["sess-2", "sess-3"].map((slug) => ({
          accountId: ACCT_A,
          slug,
          ownerId: OWNER,
          ownerType: "user",
        })) as never,
      });
      const r = await service.summary(principal, { ownerId: OWNER });
      // bs-t2 (sess-2) and PR 5 of REPO_IN (linked task bs-t3, sess-3).
      expect(r.items.map((i) => i.id).sort()).toEqual(
        ["bs-t2", String(r.items.find((i) => i.kind === "pr")?.id)].sort(),
      );
      expect(r.totals).toMatchObject({ tasks: 1, prs: 1 });
      const none = await service.summary(principal, { ownerId: "nobody" });
      expect(none.totals).toMatchObject({ tasks: 0, prs: 0 });
    });

    it("resolves an owner email, and an unknown owner matches nothing", async () => {
      const lookup = new TaskService(
        prisma,
        undefined,
        undefined,
        undefined,
        async (email: string) =>
          email === "o@example.com" ? ({ id: OWNER } as never) : null,
      );
      const svc = new BlockedSummaryService(
        prisma,
        lookup,
        new PullRequestService(prisma),
      );
      await prisma.session.deleteMany({ where: { accountId: ACCT_A } });
      await prisma.session.create({
        data: {
          accountId: ACCT_A,
          slug: "sess-2",
          ownerId: OWNER,
          ownerType: "user",
        } as never,
      });
      const hit = await svc.summary(principal, { owner: "o@example.com" });
      expect(hit.items.map((i) => i.id)).toEqual(["bs-t2"]);
      const miss = await svc.summary(principal, { owner: "x@example.com" });
      expect(miss.totals).toMatchObject({ tasks: 0, prs: 0 });
      expect(hit.ownerLookup).toBe("ok");
      expect(miss.ownerLookup).toBe("unavailable");
    });

    it("reports ownerLookup unavailable on a lookup outage, absent without owner", async () => {
      const down = new TaskService(
        prisma,
        undefined,
        undefined,
        undefined,
        async () => {
          throw new Error("principal lookup down");
        },
      );
      const svc = new BlockedSummaryService(
        prisma,
        down,
        new PullRequestService(prisma),
      );
      const out = await svc.summary(principal, { owner: "o@example.com" });
      expect(out.ownerLookup).toBe("unavailable");
      expect(out.totals).toMatchObject({ tasks: 0, prs: 0 });
      const explicit = await svc.summary(principal, {
        owner: "o@example.com",
        ownerId: OWNER,
      });
      expect(explicit.ownerLookup).toBe("ok");
      const bare = await svc.summary(principal, {});
      expect("ownerLookup" in bare).toBe(false);
    });

    it("never widens an agent Principal's scope", async () => {
      const r = await service.summary(agentA, { repo: [REPO_IN, REPO_OUT] });
      expect(r.byRepo.map((g) => g.key)).toEqual([REPO_IN]);
      expect(r.items.map((i) => i.id)).not.toContain("bs-t-out-repo");
    });
  });

  describe("dependency-blocked tasks over the narrowed columns", () => {
    // Every task here is open (never status `blocked`), so it is listed only
    // when the dependency graph computed from the narrowed select says so.
    // Dropping status, dependencies, branch, releasedAt, deployedAt or
    // assignee from BLOCKED_SUMMARY_TASK_COLUMNS flips one of these cases.
    const REPO_DEPS = "org/bs-deps";
    const principal = { ...SYSTEM_PRINCIPAL, accountId: ACCT_A };
    const open = (id: string, over: Record<string, unknown>) => ({
      id,
      accountId: ACCT_A,
      title: id,
      status: "pending",
      repo: REPO_DEPS,
      session: "sess-deps",
      ...over,
    });

    beforeEach(async () => {
      await prisma.task.createMany({
        data: [
          open("dep-cross", { status: "in_progress", branch: "feat-b" }),
          open("dep-bundled", { status: "pr_open", branch: "feat-a" }),
          open("dep-rel", {
            status: "merged",
            releasedAt: "2026-12-01T00:00:00.000Z",
          }),
          open("dep-dep", {
            status: "merged",
            deployedAt: "2026-12-01T00:00:00.000Z",
          }),
          // Waits on a cross-branch in_progress task: blocked.
          open("deps-waiting", {
            branch: "feat-a",
            dependencies: ["dep-cross"],
          }),
          // Same-branch pr_open dependency is bundled: not blocked.
          open("deps-bundled", {
            branch: "feat-a",
            dependencies: ["dep-bundled"],
          }),
          // Flagged edges satisfied by the dependency's timestamps.
          open("deps-released", { dependencies: ["dep-rel@released"] }),
          open("deps-deployed", { dependencies: ["dep-dep@deployed"] }),
          // Outside agentA's repos, but assigned to it: in its scope.
          open("deps-assigned", {
            assignee: agentA.agentId,
            dependencies: ["dep-cross"],
          }),
        ] as never,
      });
    });

    it("lists a task blocked only by an unmet dependency, not a bundled or gate-satisfied one", async () => {
      const r = await service.summary(principal, { repo: REPO_DEPS });
      expect(r.items.map((i) => i.id).sort()).toEqual([
        "deps-assigned",
        "deps-waiting",
      ]);
      expect(r.totals).toMatchObject({ tasks: 0, prs: 0, waiting: 2 });
      expect(r.byReasonCode).toEqual([]);
      expect(r.bySession).toEqual([]);
      expect(r.byRepo).toEqual([]);
      expect(r.items.find((i) => i.id === "deps-waiting")).toMatchObject({
        kind: "task",
        repo: REPO_DEPS,
        session: "sess-deps",
        blockedReasonCode: null,
        state: "waiting_on_dependency",
        waitingOn: [{ id: "dep-cross", status: "in_progress" }],
      });
    });

    it("lists an open hitl task with no dependencies, carrying hitl: true", async () => {
      // Only the hitl gate in computeBlockedBy lists this task. Dropping
      // "hitl" from BLOCKED_SUMMARY_TASK_COLUMNS leaves it undefined, so the
      // task vanishes from the summary.
      const REPO_HITL = "org/bs-hitl";
      await prisma.task.create({
        data: open("hitl-only", { repo: REPO_HITL, hitl: true }) as never,
      });
      const r = await service.summary(principal, { repo: REPO_HITL });
      expect(r.totals).toMatchObject({ tasks: 0, prs: 0, waiting: 1 });
      expect(r.items).toHaveLength(1);
      expect(r.items[0]).toMatchObject({
        kind: "task",
        id: "hitl-only",
        repo: REPO_HITL,
        hitl: true,
        state: "waiting_on_person",
        waitingOn: [],
      });
    });

    it("keeps a dependency-blocked task assigned to the agent in its scope", async () => {
      const r = await service.summary(agentA, {});
      const ids = r.items.map((i) => i.id);
      expect(ids).toContain("deps-assigned");
      expect(ids).not.toContain("deps-waiting");
    });
  });

  describe("blocked versus waiting", () => {
    const REPO = "org/bs-wait";
    const principal = { ...SYSTEM_PRINCIPAL, accountId: ACCT_A };
    const row = (id: string, over: Record<string, unknown>) => ({
      id,
      accountId: ACCT_A,
      title: id,
      status: "pending",
      repo: REPO,
      session: "sess-wait",
      ...over,
    });

    beforeEach(async () => {
      await prisma.task.createMany({
        data: [
          row("w-dep-target", { repo: "org/bs-wait-other" }),
          row("w-on-dep", { dependencies: ["w-dep-target"] }),
          row("w-on-both", { dependencies: ["w-dep-target"], hitl: true }),
          row("w-on-person", { hitl: true, session: "sess-person" }),
          row("w-blank", { status: "blocked", blockedReason: "" }),
        ] as never,
      });
      await prisma.pullRequest.createMany({
        data: [
          {
            accountId: ACCT_A,
            repo: REPO,
            prNumber: 1,
            state: "merged",
            blocked: true,
            blockedReason: "ci red",
          },
          { accountId: ACCT_A, repo: REPO, prNumber: 2, blocked: true },
        ] as never,
      });
    });

    it("counts waiting apart from blocked, in totals and groupings", async () => {
      const r = await service.summary(principal, { repo: REPO });
      expect(r.totals).toEqual({
        tasks: 1,
        prs: 1,
        waiting: 3,
        mergedStillFlagged: 1,
      });
      const states = Object.fromEntries(r.items.map((i) => [i.id, i.state]));
      expect(states["w-on-dep"]).toBe("waiting_on_dependency");
      expect(states["w-on-both"]).toBe("waiting_on_dependency");
      expect(states["w-on-person"]).toBe("waiting_on_person");
      expect(states["w-blank"]).toBe("blocked");
      expect(r.items.find((i) => i.id === "w-on-dep")?.waitingOn).toEqual([
        { id: "w-dep-target", status: "pending" },
      ]);
      // The blank block and PR 2 only: no waiting item, no merged PR.
      expect(keyed(r)).toEqual({ "(none)": 2 });
      expect(r.bySession.map((g) => g.key).sort()).toEqual([
        "(no session)",
        "sess-wait",
      ]);
      expect(r.bySession.reduce((n, g) => n + g.count, 0)).toBe(2);
      expect(r.byRepo.map((g) => [g.key, g.count])).toEqual([[REPO, 2]]);
      expect(r.items.some((i) => i.prNumber === 1)).toBe(false);
      expect(
        Object.fromEntries(r.waiting.byState.map((g) => [g.key, g.count])),
      ).toEqual({ waiting_on_dependency: 2, waiting_on_person: 1 });
      expect(
        Object.fromEntries(r.waiting.bySession.map((g) => [g.key, g.count])),
      ).toEqual({ "sess-wait": 2, "sess-person": 1 });
      expect(r.waiting.byRepo.map((g) => [g.key, g.count])).toEqual([
        [REPO, 3],
      ]);
      // Waiting is reported here only: no episode is written for it.
      expect(await prisma.blockEpisode.count({ where: { repo: REPO } })).toBe(
        0,
      );
      const pr = await prisma.pullRequest.findFirstOrThrow({
        where: { repo: REPO, prNumber: 1 },
      });
      expect(pr.blocked).toBe(true);
    });

    it("serves the same value as blockState on every task read", async () => {
      const tasks = new TaskService(prisma);
      const expected = {
        "w-on-dep": "waiting_on_dependency",
        "w-on-both": "waiting_on_dependency",
        "w-on-person": "waiting_on_person",
        "w-blank": "blocked",
      };
      const pick = (
        rows: { id: string; blockState?: unknown; state?: unknown }[],
      ) => Object.fromEntries(rows.map((t) => [t.id, t.blockState]));
      const filters = { repo: [REPO] };
      for (const f of [
        filters,
        { ...filters, state: "blocked" as const },
        { ...filters, fields: parseFields("blockState", TASK_FIELDS_SPEC) },
      ]) {
        const page = await tasks.list(principal, f);
        expect(pick(page.tasks)).toEqual(expected);
      }
      const one = await tasks.get(principal, "w-on-dep");
      expect(one.blockState).toBe("waiting_on_dependency");
      // The existing `state` field is unchanged.
      expect(one.state).toBe("blocked");
      const ready = await tasks.list(principal, { state: "ready" });
      const target = ready.tasks.find((t) => t.id === "w-dep-target");
      expect(target?.blockState).toBeNull();
    });
  });

  describe("more than one PR page", () => {
    const REPO_PAGED = "org/bs-paged";
    const principal: Principal = {
      agentId: null,
      repos: [REPO_PAGED],
      accountId: ACCT_A,
    };

    beforeEach(async () => {
      await prisma.blockEpisode.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.task.deleteMany();
      await prisma.task.createMany({
        data: Array.from({ length: 4 }, (_, i) => ({
          id: `pg-t${i}`,
          accountId: ACCT_A,
          title: `t${i}`,
          status: "blocked",
          repo: REPO_PAGED,
          session: i % 2 === 0 ? "pg-even" : "pg-odd",
          description: "heavy".repeat(100),
          blockedReason: "r",
          blockedReasonCode: "needs_human",
          blockedAt: `2026-11-0${i + 1}T00:00:00.000Z`,
        })) as never,
      });
      await prisma.pullRequest.createMany({
        data: [
          // 7 blocked PRs (3 pages of 3) plus unblocked noise.
          ...Array.from({ length: 7 }, (_, i) => ({
            accountId: ACCT_A,
            repo: REPO_PAGED,
            prNumber: 100 + i,
            title: `pr${i}`,
            blocked: true,
            blockedReason: "ci red",
            blockedReasonCode: "ci_failing",
            blockedAt: `2026-12-0${i + 1}T00:00:00.000Z`,
          })),
          ...Array.from({ length: 5 }, (_, i) => ({
            accountId: ACCT_A,
            repo: REPO_PAGED,
            prNumber: 200 + i,
            blocked: false,
          })),
        ] as never,
      });
    });

    it("walks every PR page and still counts every item when limit is smaller", async () => {
      const paged = new BlockedSummaryService(
        prisma,
        new TaskService(prisma),
        new PullRequestService(prisma),
        { prPageSize: 3 },
      );
      const small = await paged.summary(principal, { limit: 2 });
      expect(small.items.length).toBe(2);
      expect(small.nextCursor).not.toBeNull();
      expect(small.totals).toMatchObject({ tasks: 4, prs: 7 });
      const total = (g: { count: number }[]) =>
        g.reduce((n, x) => n + x.count, 0);
      expect(total(small.byReasonCode)).toBe(11);
      expect(total(small.bySession)).toBe(11);
      expect(total(small.byRepo)).toBe(11);
      expect(keyed(small)).toEqual({ needs_human: 4, ci_failing: 7 });

      // Same answer as a walk in one page, and as a limit-1000 read.
      const single = await service.summary(principal, { limit: 1000 });
      expect(single.totals).toEqual(small.totals);
      expect(single.byReasonCode).toEqual(small.byReasonCode);
      expect(single.bySession).toEqual(small.bySession);
      expect(single.items.length).toBe(11);
      expect(single.nextCursor).toBeNull();
    });

    it("issues no count query and selects narrow columns across the walk", async () => {
      const seen: { op: string; args: Record<string, unknown> }[] = [];
      const spy = (model: "pullRequest" | "task" | "blockEpisode") => {
        const delegate = prisma[model] as unknown as Record<
          string,
          (a: Record<string, unknown>) => unknown
        >;
        for (const op of ["findMany", "count"]) {
          const orig = delegate[op].bind(delegate);
          delegate[op] = (a) => {
            seen.push({ op: `${model}.${op}`, args: a });
            return orig(a);
          };
        }
      };
      spy("pullRequest");
      spy("task");
      spy("blockEpisode");
      const paged = new BlockedSummaryService(
        prisma,
        new TaskService(prisma),
        new PullRequestService(prisma),
        { prPageSize: 3 },
      );
      await paged.summary(principal, { limit: 1 });
      expect(seen.filter((c) => c.op.endsWith(".count"))).toEqual([]);
      const prReads = seen.filter((c) => c.op === "pullRequest.findMany");
      expect(prReads.length).toBe(3);
      for (const r of prReads) {
        expect(r.args.include).toBeUndefined();
        expect(r.args.select).toBeDefined();
      }
      const taskReads = seen.filter((c) => c.op === "task.findMany");
      expect(taskReads.length).toBeGreaterThan(0);
      for (const r of taskReads) {
        const sel = r.args.select as Record<string, true> | undefined;
        expect(sel).toBeDefined();
        expect(sel?.description).toBeUndefined();
      }
    });
  });

  it("re-reads a stored unclassified code from the text and leaves the rows unchanged", async () => {
    await prisma.task.create({
      data: {
        id: "bs-re",
        accountId: ACCT_A,
        title: "bs-re",
        status: "blocked",
        repo: REPO_IN,
        blockedReason: "step failed: requirements_not_met",
        blockedReasonCode: "unclassified",
        blockedAt: "2026-12-03T00:00:00.000Z",
      } as never,
    });
    // A PR with no code or text of its own: both come from its open episode.
    const pr = await prisma.pullRequest.create({
      data: {
        accountId: ACCT_A,
        repo: REPO_IN,
        prNumber: 21,
        blocked: true,
      } as never,
    });
    const episode = await prisma.blockEpisode.create({
      data: {
        accountId: ACCT_A,
        subjectKind: "pull_request",
        subjectId: pr.id,
        repo: REPO_IN,
        reasonCode: "unclassified",
        reasonText: "Squash merge failed: conflict",
        resolver: "unknown",
        hitl: false,
        startTime: new Date("2026-12-04T00:00:00.000Z"),
      },
    });

    const r = await service.summary(
      { ...SYSTEM_PRINCIPAL, accountId: ACCT_A },
      {},
    );
    expect(r.items.find((i) => i.id === "bs-re")).toMatchObject({
      blockedReasonCode: "requirements_not_met",
      resolver: "human",
      category: "plan",
    });
    expect(r.items.find((i) => i.id === pr.id)).toMatchObject({
      blockedReasonCode: "squash_merge_failed",
      resolver: "either",
      category: "merge",
    });
    const groups = Object.fromEntries(
      r.byReasonCode.map((g) => [g.key, [g.count, g.category]]),
    );
    expect(groups.requirements_not_met).toEqual([1, "plan"]);
    expect(groups.squash_merge_failed).toEqual([1, "merge"]);
    expect(groups.main_red).toEqual([1, "ci"]);
    // PR 9's own text ("x") still matches nothing.
    expect(groups.unclassified).toEqual([1, "unnamed"]);

    const task = await prisma.task.findUniqueOrThrow({
      where: { id: "bs-re" },
    });
    expect(task.blockedReasonCode).toBe("unclassified");
    const stored = await prisma.blockEpisode.findUniqueOrThrow({
      where: { id: episode.id },
    });
    expect([stored.reasonCode, stored.resolver]).toEqual([
      "unclassified",
      "unknown",
    ]);
  });
});
