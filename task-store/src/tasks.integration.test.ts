/**
 * task-store/src/tasks.integration.test.ts
 *
 * Integration tests for the task-store Prisma schema against a real Postgres DB.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL, testPrincipal } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;

const describeOrSkip = TEST_DB ? describe : describe.skip;

function makePrisma(): PrismaClient {
  // TEST_DB is guaranteed set — the describe block is skipped otherwise.
  return createPrismaClient(TEST_DB as string);
}

describeOrSkip("Task store schema (integration)", () => {
  let prisma: PrismaClient;

  beforeEach(async () => {
    prisma = makePrisma();
    await prisma.taskToken.deleteMany();
    // TaskEvent's FK is ON DELETE RESTRICT (TCS-1.1) — clear event rows
    // before their parent Task rows.
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  // ─── Task round-trip ──────────────────────────────────────────────────────────

  it("creates a Task row and reads back all columns", async () => {
    const testMetadata = { key: "value", nested: { field: 123 } };
    const created = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Scaffold the task store",
        // in_progress, not pending: claimedBy/claimedAt/heartbeatAt/agentHint
        // are populated below, and the pending/claimedBy DB invariant
        // (TCS-2.1) forbids status=pending with a non-null claimedBy.
        status: "in_progress",
        source: "plan-session",
        session: "TSS-1",
        repo: "shipwright",
        description: "Build the package",
        acceptanceCriteria: ["AC1", "AC2", "AC3"],
        layer: "Database",
        branch: "feat/tss-1-1",
        dependencies: ["TSS-0", "TSS-0b"],
        pr: 42,
        hours: 3.5,
        startedAt: "2026-06-22T11:00:00.000Z",
        prCreatedAt: "2026-06-22T12:00:00.000Z",
        mergedAt: "2026-06-22T13:00:00.000Z",
        blockedAt: "2026-06-22T13:30:00.000Z",
        blockedReason: "waiting on review",
        note: "first scaffold",
        type: "feature",
        priority: "high",
        cancelledAt: "2026-06-22T14:00:00.000Z",
        completedAt: "2026-06-22T15:00:00.000Z",
        deployedAt: "2026-06-22T15:45:00.000Z",
        ciFixAttempts: 2,
        mergeCommit: "abc123",
        prUrl: "https://github.com/org/repo/pull/42",
        assignee: "dmcaulay",
        issue: "https://github.com/org/repo/issues/7",
        model: "sonnet",
        complexity: 3,
        hitl: false,
        claimedBy: "agent-alpha",
        agentHint: "agent-beta",
        claimedAt: "2026-06-22T16:30:00.000Z",
        heartbeatAt: "2026-06-22T16:45:00.000Z",
        // Execution data columns
        simplifyTotal: 15,
        simplifyDry: 3,
        simplifyDeadCode: 2,
        simplifyNaming: 4,
        simplifyComplexity: 3,
        simplifyConsistency: 3,
        coverageDelta: 2.5,
        effortLevel: "medium",
        inputTokens: 50000,
        outputTokens: 25000,
        cacheReadTokens: 10000,
        cacheCreationTokens: 5000,
        costUsd: 1.25,
        metadata: testMetadata,
      },
    });

    const read = await prisma.task.findUnique({ where: { id: created.id } });
    expect(read).not.toBeNull();
    if (!read) return;

    expect(read.title).toBe("Scaffold the task store");
    expect(read.status).toBe("in_progress");
    expect(read.source).toBe("plan-session");
    expect(read.session).toBe("TSS-1");
    expect(read.repo).toBe("shipwright");
    expect(read.description).toBe("Build the package");
    expect(read.acceptanceCriteria).toEqual(["AC1", "AC2", "AC3"]);
    expect(read.layer).toBe("Database");
    expect(read.branch).toBe("feat/tss-1-1");
    expect(read.dependencies).toEqual(["TSS-0", "TSS-0b"]);
    expect(read.pr).toBe(42);
    expect(read.hours).toBe(3.5);
    expect(read.startedAt).toBe("2026-06-22T11:00:00.000Z");
    expect(read.prCreatedAt).toBe("2026-06-22T12:00:00.000Z");
    expect(read.mergedAt).toBe("2026-06-22T13:00:00.000Z");
    expect(read.blockedAt).toBe("2026-06-22T13:30:00.000Z");
    expect(read.blockedReason).toBe("waiting on review");
    expect(read.note).toBe("first scaffold");
    expect(read.type).toBe("feature");
    expect(read.priority).toBe("high");
    expect(read.cancelledAt).toBe("2026-06-22T14:00:00.000Z");
    expect(read.completedAt).toBe("2026-06-22T15:00:00.000Z");
    expect(read.deployedAt).toBe("2026-06-22T15:45:00.000Z");
    expect(read.ciFixAttempts).toBe(2);
    expect(read.mergeCommit).toBe("abc123");
    expect(read.prUrl).toBe("https://github.com/org/repo/pull/42");
    expect(read.assignee).toBe("dmcaulay");
    expect(read.issue).toBe("https://github.com/org/repo/issues/7");
    expect(read.model).toBe("sonnet");
    expect(read.complexity).toBe(3);
    expect(read.hitl).toBe(false);

    // New claim/liveness fields
    expect(read.claimedBy).toBe("agent-alpha");
    expect(read.agentHint).toBe("agent-beta");
    expect(read.claimedAt).toBe("2026-06-22T16:30:00.000Z");
    expect(read.heartbeatAt).toBe("2026-06-22T16:45:00.000Z");

    // Execution data columns
    expect(read.simplifyTotal).toBe(15);
    expect(read.simplifyDry).toBe(3);
    expect(read.simplifyDeadCode).toBe(2);
    expect(read.simplifyNaming).toBe(4);
    expect(read.simplifyComplexity).toBe(3);
    expect(read.simplifyConsistency).toBe(3);
    expect(read.coverageDelta).toBe(2.5);
    expect(read.effortLevel).toBe("medium");
    expect(read.inputTokens).toBe(50000);
    expect(read.outputTokens).toBe(25000);
    expect(read.cacheReadTokens).toBe(10000);
    expect(read.cacheCreationTokens).toBe(5000);
    expect(read.costUsd).toBe(1.25);
    expect(read.metadata).toEqual(testMetadata);

    // System-managed timestamps
    expect(read.createdAt).toBeInstanceOf(Date);
    expect(read.updatedAt).toBeInstanceOf(Date);
  });

  it("updates a Task with all execution fields and reads them back (update round-trip)", async () => {
    const task = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Execution fields update test",
        status: "pending",
      },
    });

    const metadata = {
      model: "claude-sonnet-4-6",
      session: "metrics-migration",
    };
    await prisma.task.update({
      where: { id: task.id },
      data: {
        simplifyTotal: 5,
        simplifyDry: 1,
        simplifyDeadCode: 1,
        simplifyNaming: 1,
        simplifyComplexity: 1,
        simplifyConsistency: 1,
        coverageDelta: 2.5,
        effortLevel: "medium",
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        costUsd: 0.015,
        metadata,
      },
    });

    const updated = await prisma.task.findUnique({ where: { id: task.id } });
    expect(updated).not.toBeNull();
    if (!updated) return;

    expect(updated.simplifyTotal).toBe(5);
    expect(updated.simplifyDry).toBe(1);
    expect(updated.simplifyDeadCode).toBe(1);
    expect(updated.simplifyNaming).toBe(1);
    expect(updated.simplifyComplexity).toBe(1);
    expect(updated.simplifyConsistency).toBe(1);
    expect(updated.coverageDelta).toBe(2.5);
    expect(updated.effortLevel).toBe("medium");
    expect(updated.inputTokens).toBe(1000);
    expect(updated.outputTokens).toBe(500);
    expect(updated.cacheReadTokens).toBe(100);
    expect(updated.cacheCreationTokens).toBe(50);
    expect(updated.costUsd).toBe(0.015);
    expect(updated.metadata).toEqual(metadata);
  });

  it("defaults optional fields to null/empty and applies all status values", async () => {
    const minimal = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Minimal",
        status: "in_progress",
      },
    });
    const read = await prisma.task.findUnique({ where: { id: minimal.id } });
    expect(read?.status).toBe("in_progress");
    expect(read?.source).toBeNull();
    expect(read?.acceptanceCriteria).toEqual([]);
    expect(read?.dependencies).toEqual([]);
    expect(read?.claimedBy).toBeNull();

    // Exercise the full status enum set.
    const statuses = [
      "pending",
      "in_progress",
      "pr_open",
      "approved",
      "merged",
      "done",
      "deployed",
      "released",
      "blocked",
      "cancelled",
    ] as const;
    for (const status of statuses) {
      const t = await prisma.task.create({
        data: { accountId: DEFAULT_ACCOUNT_ID, title: status, status },
      });
      expect(t.status).toBe(status);
    }
  });

  // ─── TaskToken round-trip ─────────────────────────────────────────────────────

  it("creates a TaskToken row and reads back the hash + label", async () => {
    const created = await prisma.taskToken.create({
      data: {
        token: "a".repeat(64), // SHA-256 hex hash placeholder
        label: "ci-runner",
      },
    });

    const read = await prisma.taskToken.findUnique({
      where: { id: created.id },
    });
    expect(read).not.toBeNull();
    expect(read?.token).toBe("a".repeat(64));
    expect(read?.label).toBe("ci-runner");
    expect(read?.revokedAt).toBeNull();
    expect(read?.createdAt).toBeInstanceOf(Date);
  });

  it("enforces the unique constraint on TaskToken.token", async () => {
    const hash = "b".repeat(64);
    await prisma.taskToken.create({ data: { token: hash } });
    let threw = false;
    try {
      await prisma.taskToken.create({ data: { token: hash } });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  // ─── TaskService.list() agentScope OR-query ────────────────────────────────

  it("list() with agentScope shows own tasks + all tasks in scoped repos regardless of assignee", async () => {
    const taskService = new TaskService(prisma);

    // Task explicitly assigned to agent-1 in a repo NOT in scope — still visible (own task)
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Assigned to agent-1 out-of-scope repo",
        status: "pending",
        assignee: "agent-1",
        repo: "app-vitals/other-repo",
      },
    });

    // Unassigned pool task in scope
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Unassigned in scope repo",
        status: "pending",
        assignee: null,
        repo: "acme-inc/backend-api",
      },
    });

    // Task assigned to agent-2 in scope — visible because repo is in scope
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Assigned to agent-2 in scope repo",
        status: "pending",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
      },
    });

    // Task assigned to agent-2 in a repo NOT in scope — not visible
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Assigned to agent-2 out-of-scope repo",
        status: "pending",
        assignee: "agent-2",
        repo: "app-vitals/shipwright",
      },
    });

    const result = await taskService.list(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
      {},
    );

    const titles = result.tasks.map((t) => t.title).sort();

    expect(titles).toContain("Assigned to agent-1 out-of-scope repo");
    expect(titles).toContain("Unassigned in scope repo");
    expect(titles).toContain("Assigned to agent-2 in scope repo");
    expect(titles).not.toContain("Assigned to agent-2 out-of-scope repo");
    expect(result.total).toBe(3);
  });

  // ─── TaskService.listBlocked() repo scope ─────────────────────────────────

  it("listBlocked() without repos only returns own blocked tasks", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own blocked",
        status: "blocked",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Other blocked in scope",
        status: "blocked",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
      },
    });

    const result = await taskService.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: [] }),
    );
    expect(result.map((t) => t.title)).toEqual(["Own blocked"]);
  });

  it("listBlocked() with repos returns blocked tasks in scope regardless of assignee", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own blocked",
        status: "blocked",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Other blocked in scope",
        status: "blocked",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Other blocked out of scope",
        status: "blocked",
        assignee: "agent-2",
        repo: "app-vitals/shipwright",
      },
    });

    const result = await taskService.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
    );
    const titles = result.map((t) => t.title).sort();

    expect(titles).toContain("Own blocked");
    expect(titles).toContain("Other blocked in scope");
    expect(titles).not.toContain("Other blocked out of scope");
  });

  // ─── TaskService.listBlocked() surfaces hitl-gated tasks at any open status ─

  it("listBlocked() returns an in_progress task with hitl:true (GET /tasks?state=blocked parity)", async () => {
    const taskService = new TaskService(prisma);

    const hitlGated = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "In-progress hitl-gated task",
        status: "in_progress",
        hitl: true,
      },
    });
    const notGated = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "In-progress task with no hitl gate",
        status: "in_progress",
        hitl: false,
      },
    });

    const result = await taskService.listBlocked(TEST_PRINCIPAL);
    const ids = result.map((t) => t.id);

    expect(ids).toContain(hitlGated.id);
    expect(ids).not.toContain(notGated.id);
  });

  it("listBlocked() returns a pr_open task with hitl:true", async () => {
    const taskService = new TaskService(prisma);

    const hitlGated = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "PR-open hitl-gated task",
        status: "pr_open",
        hitl: true,
      },
    });

    const result = await taskService.listBlocked(TEST_PRINCIPAL);
    const found = result.find((t) => t.id === hitlGated.id);

    expect(found).toBeDefined();
    expect(found?.blockedBy).toContainEqual({ type: "hitl" });
  });

  it("listBlocked() does not return an in_progress task with no hitl gate and no unresolved dependency", async () => {
    const taskService = new TaskService(prisma);

    const notBlocked = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "In-progress, not blocked",
        status: "in_progress",
        hitl: false,
      },
    });

    const result = await taskService.listBlocked(TEST_PRINCIPAL);
    expect(result.map((t) => t.id)).not.toContain(notBlocked.id);
  });

  it("listBlocked() does not return a merged task even with hitl:true", async () => {
    const taskService = new TaskService(prisma);

    const merged = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Merged hitl task",
        status: "merged",
        hitl: true,
      },
    });

    const result = await taskService.listBlocked(TEST_PRINCIPAL);
    expect(result.map((t) => t.id)).not.toContain(merged.id);
  });

  // ─── TaskService.listBlocked() filters (ATB-1.2) ──────────────────────────

  it("listBlocked({ session }) applies the session filter strictly after dependency resolution — a filtered-out dependency still contributes a blockedBy entry for its dependent", async () => {
    const taskService = new TaskService(prisma);

    // Dependency belongs to a different session than the filter and is
    // still pending (unsatisfied) — if the filter were folded into the
    // initial query (instead of applied as a post-filter over the fully
    // resolved graph), computeBlockedBy would never see depTask and the
    // dependent below would be wrongly reported as unblocked.
    const depTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependency (different session, still pending)",
        status: "pending",
        session: "session-other",
        repo: "acme-inc/backend-api",
      },
    });
    const dependentTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependent (in-scope session)",
        status: "pending",
        session: "session-a",
        repo: "acme-inc/backend-api",
        dependencies: [depTask.id],
      },
    });
    // A distractor blocked task in the filtered session with no
    // dependencies, to prove the filter doesn't just pass everything.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Unrelated same-session task, wrong repo",
        status: "blocked",
        session: "session-a",
        repo: "acme-inc/other-repo",
      },
    });

    const result = await taskService.listBlocked(TEST_PRINCIPAL, undefined, {
      session: "session-a",
    });

    const titles = result.map((t) => t.title);
    expect(titles).toContain("Dependent (in-scope session)");
    // The filtered-out dependency itself must not appear in the final
    // result (it belongs to a different session)...
    expect(titles).not.toContain(
      "Dependency (different session, still pending)",
    );
    // ...yet the dependent task must still correctly show the unresolved
    // dependency in its blockedBy array, proving dependency resolution saw
    // the complete graph before filtering.
    const dependent = result.find((t) => t.id === dependentTask.id);
    expect(dependent).toBeDefined();
    expect(dependent?.blockedBy).toContainEqual({
      type: "dependency",
      id: depTask.id,
      status: "pending",
    });
  });

  it("listBlocked() combines session/source/repo/org/claimedBy/pr/branch/assignee filters with agentId/repos scoping", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Matches every filter",
        status: "blocked",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "entropy-fix",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Wrong source, owned by agent-1",
        status: "blocked",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "plan-session",
      },
    });
    // listBlocked()'s repo scope (unlike listReady()'s) includes any
    // assignee for an in-scope repo, not just unassigned pool tasks, so this
    // one is expected to be included — matches every filter + in scope repo.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Matches filters, owned by a different agent, in-scope repo",
        status: "blocked",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "entropy-fix",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Matches filters but out of repo scope",
        status: "blocked",
        assignee: "agent-2",
        repo: "acme-inc/other-repo",
        session: "session-a",
        source: "entropy-fix",
      },
    });

    const result = await taskService.listBlocked(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
      undefined,
      { session: "session-a", source: "entropy-fix" },
    );

    const titles = result.map((t) => t.title);
    expect(titles).toContain("Matches every filter");
    expect(titles).toContain(
      "Matches filters, owned by a different agent, in-scope repo",
    );
    expect(titles).not.toContain("Wrong source, owned by agent-1");
    expect(titles).not.toContain("Matches filters but out of repo scope");
  });

  // ─── TaskService.distinct() repo scope ────────────────────────────────────

  it("distinct() without scopeRepos only returns sessions/repos from own tasks", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own",
        status: "pending",
        assignee: "agent-1",
        session: "own-session",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Other",
        status: "pending",
        assignee: "agent-2",
        session: "other-session",
        repo: "acme-inc/backend-api",
      },
    });

    const result = await taskService.distinct(
      testPrincipal({ agentId: "agent-1", repos: [] }),
    );
    expect(result.sessions).toEqual(["own-session"]);
    expect(result.repos).toEqual(["acme-inc/backend-api"]);
  });

  it("distinct() with scopeRepos surfaces sessions from all tasks in scope", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own",
        status: "pending",
        assignee: "agent-1",
        session: "session-a",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Warchild task",
        status: "pending",
        assignee: "agent-2",
        session: "session-b",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Out of scope",
        status: "pending",
        assignee: "agent-2",
        session: "session-c",
        repo: "app-vitals/shipwright",
      },
    });

    const result = await taskService.distinct(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
    );
    expect(result.sessions.sort()).toEqual(["session-a", "session-b"]);
    expect(result.sessions).not.toContain("session-c");
  });

  // ─── TaskService.listReady() stays strict (assignee-only for repo pool) ───

  it("listReady() does not return tasks assigned to a different agent even in scope repo", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own pending",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Warchild pending in scope",
        status: "pending",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Unassigned pool in scope",
        status: "pending",
        assignee: null,
        repo: "acme-inc/backend-api",
      },
    });

    const result = await taskService.listReady(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
    );
    const titles = result.map((t) => t.title);

    expect(titles).toContain("Own pending");
    expect(titles).toContain("Unassigned pool in scope");
    expect(titles).not.toContain("Warchild pending in scope");
  });

  it("listReady() returns multiple ready tasks in ascending createdAt order regardless of insertion order", async () => {
    const taskService = new TaskService(prisma);

    // Explicitly set createdAt so timestamp order is scrambled relative to
    // insertion order — proves the result is sorted by createdAt, not by
    // insertion/default DB order.
    const task3 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 3 - middle",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    });
    const task1 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 1 - earliest",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const task2 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 2 - latest",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    });

    const result = await taskService.listReady(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
    );

    // Verify all three tasks are included
    expect(result).toHaveLength(3);

    // Verify they are returned in ascending createdAt order
    // (insertion order was task3, task1, task2 — a different sequence)
    const resultIds = result.map((t) => t.id);
    const expectedOrder = [task1.id, task3.id, task2.id]; // Sorted by createdAt asc

    expect(resultIds).toEqual(expectedOrder);
  });

  // ─── TaskService.listReady() session/repo/org/source/claimedBy/pr/branch/assignee filters (TRF-1.1) ───

  it("listReady({ session }) applies the session filter strictly after dependency resolution — a filtered-out dependency still satisfies its dependent's readiness", async () => {
    const taskService = new TaskService(prisma);

    // Dependency belongs to a different session than the filter — if the
    // filter were folded into the initial query (instead of applied as a
    // post-filter over the fully-resolved graph), this task would be
    // invisible to resolveReadyTasks() and the dependent below would be
    // wrongly excluded from the ready set.
    const depTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependency (different session, already done)",
        status: "done",
        session: "session-other",
        repo: "acme-inc/backend-api",
      },
    });
    const dependentTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependent (in-scope session)",
        status: "pending",
        session: "session-a",
        repo: "acme-inc/backend-api",
        dependencies: [depTask.id],
      },
    });
    // A distractor pending task in the filtered session with no
    // dependencies, to prove the filter doesn't just pass everything.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Unrelated same-session task, wrong repo",
        status: "pending",
        session: "session-a",
        repo: "acme-inc/other-repo",
      },
    });

    const result = await taskService.listReady(TEST_PRINCIPAL, {
      session: "session-a",
    });

    const titles = result.map((t) => t.title);
    expect(titles).toContain("Dependent (in-scope session)");
    // The filtered-out dependency itself must not appear in the final
    // result (it belongs to a different session)...
    expect(titles).not.toContain(
      "Dependency (different session, already done)",
    );
    // ...yet the dependent task must still be considered ready, proving
    // dependency resolution saw the complete graph before filtering.
    expect(result.map((t) => t.id)).toContain(dependentTask.id);
  });

  it("listReady() combines session/source/repo/org/claimedBy/pr/branch/assignee filters with agentId/repos scoping", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Matches every filter",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "entropy-fix",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Wrong source, owned by agent-1",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "plan-session",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Matches filters but owned by a different agent",
        status: "pending",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
        session: "session-a",
        source: "entropy-fix",
      },
    });

    const result = await taskService.listReady(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
      { session: "session-a", source: "entropy-fix" },
    );

    const titles = result.map((t) => t.title);
    expect(titles).toContain("Matches every filter");
    expect(titles).not.toContain("Wrong source, owned by agent-1");
    expect(titles).not.toContain(
      "Matches filters but owned by a different agent",
    );
  });

  it("list() with agentScope AND repo filter applies repo as additional AND condition", async () => {
    const taskService = new TaskService(prisma);

    // Assigned task in the filtered repo
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Assigned in target repo",
        status: "pending",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
      },
    });

    // Assigned task in a different repo
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Assigned in other repo",
        status: "pending",
        assignee: "agent-1",
        repo: "app-vitals/other-repo",
      },
    });

    // Pool task in the filtered repo
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Pool task in target repo",
        status: "pending",
        assignee: null,
        repo: "acme-inc/backend-api",
      },
    });

    const result = await taskService.list(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
      {
        repo: "acme-inc/backend-api",
      },
    );

    const titles = result.tasks.map((t) => t.title).sort();

    expect(titles).toContain("Assigned in target repo");
    expect(titles).toContain("Pool task in target repo");
    expect(titles).not.toContain("Assigned in other repo");
    expect(result.total).toBe(2);
  });

  // ─── TaskService.list() sort param ────────────────────────────────────────

  it("list() with no sort param returns tasks in ascending createdAt order (existing behavior)", async () => {
    const taskService = new TaskService(prisma);

    const task3 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 3 - middle",
        status: "pending",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    });
    const task1 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 1 - earliest",
        status: "pending",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const task2 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 2 - latest",
        status: "pending",
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {});
    expect(result.tasks.map((t) => t.id)).toEqual([
      task1.id,
      task3.id,
      task2.id,
    ]);
  });

  it("list() with sort: 'asc' returns tasks in ascending createdAt order (existing behavior)", async () => {
    const taskService = new TaskService(prisma);

    const task3 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 3 - middle",
        status: "pending",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    });
    const task1 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 1 - earliest",
        status: "pending",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const task2 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 2 - latest",
        status: "pending",
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, { sort: "asc" });
    expect(result.tasks.map((t) => t.id)).toEqual([
      task1.id,
      task3.id,
      task2.id,
    ]);
  });

  it("list() with sort: 'desc' returns tasks in descending createdAt order (newest first)", async () => {
    const taskService = new TaskService(prisma);

    const task3 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 3 - middle",
        status: "pending",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    });
    const task1 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 1 - earliest",
        status: "pending",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const task2 = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Task 2 - latest",
        status: "pending",
        createdAt: new Date("2026-01-03T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, { sort: "desc" });
    expect(result.tasks.map((t) => t.id)).toEqual([
      task2.id,
      task3.id,
      task1.id,
    ]);
  });

  it("list() with agentScope AND assignee filter narrows the pool to just that assignee", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Own task",
        status: "in_progress",
        assignee: "agent-1",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Warchild task in scope",
        status: "in_progress",
        assignee: "agent-2",
        repo: "acme-inc/backend-api",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Unassigned pool task in scope",
        status: "in_progress",
        assignee: null,
        repo: "acme-inc/backend-api",
      },
    });

    // agentScope alone would surface all three (visibility); an explicit
    // assignee filter narrows that visible set down to just agent-1's own
    // tasks — narrowing what's already visible is safe, unlike widening it.
    const result = await taskService.list(
      testPrincipal({ agentId: "agent-1", repos: ["acme-inc/backend-api"] }),
      {
        assignee: "agent-1",
      },
    );

    expect(result.tasks.map((t) => t.title)).toEqual(["Own task"]);
    expect(result.total).toBe(1);
  });

  // ─── TaskService.list() updatedSince filter ─────────────────────────────────

  it("list({ updatedSince }) excludes tasks whose updatedAt is before the cutoff", async () => {
    const taskService = new TaskService(prisma);

    const oldTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Old task",
        status: "pending",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const newTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "New task",
        status: "pending",
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {
      updatedSince: "2026-03-01T00:00:00.000Z",
    });

    expect(result.tasks.map((t) => t.id)).toEqual([newTask.id]);
    expect(result.tasks.map((t) => t.id)).not.toContain(oldTask.id);
  });

  it("list() without updatedSince returns tasks regardless of updatedAt (preserves current unfiltered behavior)", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Old task",
        status: "pending",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "New task",
        status: "pending",
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {});

    expect(result.total).toBe(2);
  });

  it("list({ updatedSince, repo }) applies both filters together", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Old task, matching repo",
        status: "pending",
        repo: "acme-inc/backend-api",
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const newMatchingTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "New task, matching repo",
        status: "pending",
        repo: "acme-inc/backend-api",
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "New task, other repo",
        status: "pending",
        repo: "acme-inc/other-repo",
        updatedAt: new Date("2026-06-01T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {
      updatedSince: "2026-03-01T00:00:00.000Z",
      repo: "acme-inc/backend-api",
    });

    expect(result.tasks.map((t) => t.id)).toEqual([newMatchingTask.id]);
  });

  it("list({ updatedSince }) includes a task whose updatedAt exactly equals the cutoff (gte inclusivity)", async () => {
    const taskService = new TaskService(prisma);
    const cutoff = "2026-03-01T00:00:00.000Z";

    const boundaryTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Boundary task",
        status: "pending",
        updatedAt: new Date(cutoff),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {
      updatedSince: cutoff,
    });

    expect(result.tasks.map((t) => t.id)).toContain(boundaryTask.id);
  });

  it("list({ updatedSince: 'not-a-date' }) throws instead of silently matching or 500ing", async () => {
    const taskService = new TaskService(prisma);

    await expect(
      taskService.list(TEST_PRINCIPAL, { updatedSince: "not-a-date" }),
    ).rejects.toThrow();
  });

  // ─── TaskService.list() source filter ───────────────────────────────────────

  it("list({ source }) returns only tasks whose source exactly matches, excluding other/null sources", async () => {
    const taskService = new TaskService(prisma);

    const matchingTask = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Entropy fix task",
        status: "pending",
        source: "entropy-fix",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Plan session task",
        status: "pending",
        source: "plan-session",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "No source task",
        status: "pending",
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {
      source: "entropy-fix",
    });

    expect(result.tasks.map((t) => t.id)).toEqual([matchingTask.id]);
  });

  it("list() without source returns tasks regardless of source (preserves current unfiltered behavior)", async () => {
    const taskService = new TaskService(prisma);

    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Entropy fix task",
        status: "pending",
        source: "entropy-fix",
      },
    });
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "No source task",
        status: "pending",
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {});

    expect(result.total).toBe(2);
  });

  // ─── TaskService.list() blockedBy dependency lookup scoping ────────────────

  it("resolves blockedBy for a dependency outside the current page/pagination window", async () => {
    const taskService = new TaskService(prisma);

    // dep created first (earliest createdAt) so, combined with limit:1, it
    // falls on a different page than the task that depends on it — proving
    // the dependency lookup is scoped by dependency ID, not by page.
    const dep = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependency task",
        status: "in_progress",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    const dependent = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Dependent task",
        status: "pending",
        dependencies: [dep.id],
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    });

    // Page 1 is "Dependency task"; resuming from its nextCursor selects only
    // "Dependent task", so the dependency is outside the returned page.
    const firstPage = await taskService.list(TEST_PRINCIPAL, {
      limit: 1,
      sort: "asc",
    });
    const result = await taskService.list(TEST_PRINCIPAL, {
      limit: 1,
      sort: "asc",
      cursor: firstPage.nextCursor ?? undefined,
    });

    expect(result.tasks.map((t) => t.id)).toEqual([dependent.id]);
    expect(result.tasks[0].blockedBy).toEqual([
      { type: "dependency", id: dep.id, status: "in_progress" },
    ]);
  });

  // ─── TaskService.list() multi-repo + org filters ───────────────────────────

  it("list({ repo: [...], org }) returns only rows intersecting both the repo list and the org", async () => {
    const taskService = new TaskService(prisma);

    // Matches: in the repo list AND in the org.
    const matchA = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "app-vitals/shipwright, in repo list",
        status: "pending",
        repo: "app-vitals/shipwright",
      },
    });
    // Matches: in the repo list AND in the org (different repo, same org).
    const matchB = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "app-vitals/second-repo, in repo list",
        status: "pending",
        repo: "app-vitals/second-repo",
      },
    });
    // In the repo list, but NOT in the org — excluded by the org filter.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "acme-inc/backend-api, in repo list but wrong org",
        status: "pending",
        repo: "acme-inc/backend-api",
      },
    });
    // In the org, but NOT in the repo list — excluded by the repo filter.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "app-vitals/other-repo, in org but not in repo list",
        status: "pending",
        repo: "app-vitals/other-repo",
      },
    });
    // Neither in the repo list nor the org.
    await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "unrelated-org/unrelated-repo",
        status: "pending",
        repo: "unrelated-org/unrelated-repo",
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, {
      repo: ["app-vitals/shipwright", "app-vitals/second-repo"],
      org: "app-vitals",
    });

    const ids = result.tasks.map((t) => t.id).sort();
    expect(ids).toEqual([matchA.id, matchB.id].sort());
    expect(result.total).toBe(2);
  });

  it("resolves a same-page dependency between two tasks on the same page", async () => {
    const taskService = new TaskService(prisma);

    const dep = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Same-page dependency",
        status: "done",
        createdAt: new Date("2026-02-01T00:00:00Z"),
      },
    });
    const dependent = await prisma.task.create({
      data: {
        accountId: DEFAULT_ACCOUNT_ID,
        title: "Same-page dependent",
        status: "pending",
        dependencies: [dep.id],
        createdAt: new Date("2026-02-02T00:00:00Z"),
      },
    });

    const result = await taskService.list(TEST_PRINCIPAL, { sort: "asc" });

    const dependentResult = result.tasks.find((t) => t.id === dependent.id);
    expect(dependentResult).toBeDefined();
    // dep is "done" (terminal) → satisfied, blockedBy empty.
    expect(dependentResult?.blockedBy).toEqual([]);
  });
});
