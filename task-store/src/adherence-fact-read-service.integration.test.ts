/**
 * task-store/src/adherence-fact-read-service.integration.test.ts
 *
 * AdherenceFactReadService against a real Postgres DB:
 *   - tasks carry their verification checks, and tasks and PR records their
 *     gate events and closing-message events, joined server-side
 *   - a cursor walk returns every task then every PR exactly once
 *   - taskIds / prRefs / since select as documented
 *   - the Principal's account and repos scope tasks, PRs and the joined rows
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
  AdherenceFactReadService,
  type AdherenceFactResult,
} from "./adherence-fact-read-service.ts";
import { closingMessageEventValue } from "./closing-message.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_IN = "org/af-in";
const REPO_OUT = "org/af-out";
const ACCT_A = "acct-af-a";
const ACCT_B = "acct-af-b";
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

const agentA: Principal = {
  agentId: "agent-af",
  repos: [REPO_IN],
  accountId: ACCT_A,
};

describeOrSkip("AdherenceFactReadService (integration)", () => {
  let prisma: PrismaClient;
  let service: AdherenceFactReadService;
  let prIds: Record<string, string>;

  async function walk(
    principal: Principal,
    filter: Parameters<AdherenceFactReadService["list"]>[1] = {},
  ): Promise<AdherenceFactResult[]> {
    const pages: AdherenceFactResult[] = [];
    let cursor: string | undefined;
    do {
      const page = await service.list(principal, { ...filter, cursor });
      pages.push(page);
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && pages.length < 50);
    return pages;
  }
  const taskIdsOf = (pages: AdherenceFactResult[]) =>
    pages.flatMap((p) => p.tasks.map((t) => t.id));
  const prKeysOf = (pages: AdherenceFactResult[]) =>
    pages.flatMap((p) => p.prs.map((r) => `${r.repo}#${r.prNumber}`));
  const taskOf = (pages: AdherenceFactResult[], id: string) =>
    pages.flatMap((p) => p.tasks).find((t) => t.id === id);
  const prOf = (pages: AdherenceFactResult[], prNumber: number) =>
    pages.flatMap((p) => p.prs).find((p) => p.prNumber === prNumber);

  const taskEvent = (
    taskId: string,
    field: string,
    method: string,
    newValue: string | null,
    minutes = 0,
  ) =>
    prisma.taskEvent.create({
      data: {
        taskId,
        field,
        method,
        newValue,
        at: at(minutes).toISOString(),
        createdAt: at(minutes),
      },
    });
  const prEvent = (
    key: string,
    field: string,
    method: string,
    newValue: string | null,
    minutes = 0,
  ) =>
    prisma.pullRequestEvent.create({
      data: {
        prRecordId: prIds[key] as string,
        field,
        method,
        newValue,
        at: at(minutes).toISOString(),
        createdAt: at(minutes),
      },
    });
  const taskClosing = (
    taskId: string,
    newValue: string | null,
    minutes?: number,
  ) =>
    taskEvent(
      taskId,
      "closingMessage",
      "recordClosingMessage",
      newValue,
      minutes,
    );
  const prClosing = (key: string, newValue: string | null, minutes?: number) =>
    prEvent(key, "closingMessage", "recordClosingMessage", newValue, minutes);

  // One client for the file: a client per test leaves its pooled connections
  // open, and the shared CI Postgres runs out of them in later files.
  beforeAll(() => {
    prisma = createPrismaClient(TEST_DB as string);
  });

  beforeEach(async () => {
    await prisma.verificationCheck.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    service = new AdherenceFactReadService(prisma);

    const mkTask = (
      id: string,
      minutes: number,
      accountId: string,
      repo: string,
      pr?: number,
    ) =>
      prisma.task.create({
        data: {
          id,
          accountId,
          title: id,
          status: "pending",
          repo,
          pr,
          updatedAt: at(minutes),
        },
      });
    await mkTask("af-t1", 0, ACCT_A, REPO_IN, 7);
    await mkTask("af-t2", 1, ACCT_A, REPO_IN);
    await mkTask("af-t3", 2, ACCT_A, REPO_IN);
    await mkTask("af-t-out-repo", 1, ACCT_A, REPO_OUT);
    await mkTask("af-t-other-acct", 1, ACCT_B, REPO_IN);

    const mkPr = (
      key: string,
      minutes: number,
      accountId: string,
      repo: string,
      prNumber: number,
    ) =>
      prisma.pullRequest
        .create({
          data: { accountId, repo, prNumber, updatedAt: at(minutes) },
        })
        .then((r) => {
          prIds[key] = r.id;
        });
    prIds = {};
    await mkPr("p7", 3, ACCT_A, REPO_IN, 7);
    await mkPr("p8", 4, ACCT_A, REPO_IN, 8);
    await mkPr("p9", 5, ACCT_A, REPO_IN, 9);
    await mkPr("p-out-repo", 4, ACCT_A, REPO_OUT, 7);
    await mkPr("p-other-acct", 4, ACCT_B, REPO_IN, 7);

    const mkCheck = (taskId: string, accountId: string, status: string) =>
      prisma.verificationCheck.create({
        data: {
          accountId,
          taskId,
          repo: REPO_IN,
          checkName: "lint",
          status: status as "ran_passed",
          at: "2026-12-01T00:00:00.000Z",
        },
      });
    await mkCheck("af-t1", ACCT_A, "ran_passed");
    await mkCheck("af-t1", ACCT_A, "ran_failed");
    await mkCheck("af-t-other-acct", ACCT_B, "ran_passed");

    const mkEvent = (key: string, field: string, method: string) =>
      prisma.pullRequestEvent.create({
        data: {
          prRecordId: prIds[key] as string,
          field,
          method,
          newValue: JSON.stringify({ outcome: "pass" }),
          at: "2026-12-01T00:00:00.000Z",
        },
      });
    await mkEvent("p7", "gate", "recordGate");
    await mkEvent("p7", "reviewState", "patch");
    await mkEvent("p8", "gate", "recordGate");
  });

  afterAll(async () => {
    // Leave no rows behind: other integration files delete tasks/PRs without
    // clearing these children and would hit FK violations.
    await prisma?.verificationCheck.deleteMany();
    await prisma?.pullRequestEvent.deleteMany();
    await prisma?.prFinding.deleteMany();
    await prisma?.pullRequest.deleteMany();
    await prisma?.taskEvent.deleteMany();
    await prisma?.task.deleteMany();
    await prisma?.$disconnect();
  });

  it("joins checks onto tasks and gate events onto PRs", async () => {
    const pages = await walk(agentA);
    const t1 = pages.flatMap((p) => p.tasks).find((t) => t.id === "af-t1");
    expect(t1?.checks.map((c) => c.status).sort()).toEqual([
      "ran_failed",
      "ran_passed",
    ]);
    const prs = pages.flatMap((p) => p.prs);
    expect(prs.find((p) => p.prNumber === 7)?.gateEvents).toHaveLength(1);
    expect(prs.find((p) => p.prNumber === 8)?.gateEvents).toHaveLength(1);
    expect(prs.find((p) => p.prNumber === 9)?.gateEvents).toEqual([]);
  });

  it("returns each check's reasonCategory and learnedFromCategory, null when unset", async () => {
    await prisma.verificationCheck.create({
      data: {
        accountId: ACCT_A,
        taskId: "af-t2",
        repo: REPO_IN,
        checkName: "unit",
        status: "skipped",
        reasonCategory: "learned_skip",
        learnedFromCategory: "missing_tool",
        at: "2026-12-01T00:00:00.000Z",
      },
    });

    const pages = await walk(agentA);

    expect(taskOf(pages, "af-t2")?.checks).toEqual([
      {
        status: "skipped",
        checkName: "unit",
        at: "2026-12-01T00:00:00.000Z",
        reasonCategory: "learned_skip",
        learnedFromCategory: "missing_tool",
      },
    ]);
    expect(
      taskOf(pages, "af-t1")?.checks.map((c) => [
        c.reasonCategory,
        c.learnedFromCategory,
      ]),
    ).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it("returns a task's gate events on its row, oldest first", async () => {
    const gate = (runId: string, minutes: number) =>
      taskEvent(
        "af-t1",
        "gate",
        "recordGate",
        JSON.stringify({ outcome: "miss", runId }),
        minutes,
      );
    // Inserted newest first, so insertion order cannot stand in for the sort.
    const second = await gate("run-2", 20);
    const first = await gate("run-1", 10);
    await taskEvent("af-t1", "status", "patch", "in_progress", 5);
    await taskEvent("af-t1", "gate", "patch", "other-method", 6);

    const pages = await walk(agentA);

    expect(taskOf(pages, "af-t1")?.gateEvents).toEqual(
      [first, second].map((e) => ({
        id: e.id,
        field: "gate",
        method: "recordGate",
        newValue: e.newValue,
        at: e.at,
      })),
    );
    expect(taskOf(pages, "af-t2")?.gateEvents).toEqual([]);
  });

  it("scopes task events to the principal's account and repos like the task", async () => {
    for (const id of ["af-t1", "af-t-out-repo", "af-t-other-acct"]) {
      await taskEvent(id, "gate", "recordGate", JSON.stringify({ task: id }));
      await taskClosing(
        id,
        closingMessageEventValue({ runId: `run-${id}`, message: "text" }),
      );
    }
    const runsOf = (pages: AdherenceFactResult[]) =>
      pages
        .flatMap((p) => p.tasks)
        .flatMap((t) => t.closingEvents.map((e) => e.runId));
    const gatesOf = (pages: AdherenceFactResult[]) =>
      pages.flatMap((p) => p.tasks).flatMap((t) => t.gateEvents);

    const scoped = await walk(agentA, {
      taskIds: ["af-t1", "af-t-out-repo", "af-t-other-acct"],
    });
    expect(runsOf(scoped)).toEqual(["run-af-t1"]);
    expect(gatesOf(scoped)).toHaveLength(1);

    const all = await walk(SYSTEM_PRINCIPAL);
    expect(runsOf(all).sort()).toEqual([
      "run-af-t-other-acct",
      "run-af-t-out-repo",
      "run-af-t1",
    ]);
    expect(gatesOf(all)).toHaveLength(3);
  });

  it("returns closing events on task and PR rows, with or without stated lines, oldest first", async () => {
    const statedReasons = [{ step: "6.5", reason: "nothing to verify" }];
    const stepsRan = [{ step: "9.5", result: "ran it" }];
    const stated = (runId: string) =>
      closingMessageEventValue({
        runId,
        phase: "patch",
        message: "text",
        statedReasons,
        stepsRan,
      });
    const bare = (runId: string) =>
      closingMessageEventValue({ runId, message: "text" });
    await taskClosing("af-t1", bare("task-run-2"), 20);
    await taskClosing("af-t1", stated("task-run-1"), 10);
    await prClosing("p7", bare("pr-run-2"), 20);
    await prClosing("p7", stated("pr-run-1"), 10);

    const pages = await walk(agentA);

    const expected = (prefix: string) => [
      { runId: `${prefix}-run-1`, statedReasons, stepsRan },
      { runId: `${prefix}-run-2`, statedReasons: [], stepsRan: [] },
    ];
    expect(taskOf(pages, "af-t1")?.closingEvents).toEqual(expected("task"));
    expect(prOf(pages, 7)?.closingEvents).toEqual(expected("pr"));
    expect(taskOf(pages, "af-t2")?.closingEvents).toEqual([]);
    expect(prOf(pages, 9)?.closingEvents).toEqual([]);
    // Closing events are not gate events.
    expect(taskOf(pages, "af-t1")?.gateEvents).toEqual([]);
    expect(prOf(pages, 7)?.gateEvents).toHaveLength(1);
  });

  it("never returns closing message text", async () => {
    const secret = "CLOSING-TEXT-SENTINEL";
    const value = JSON.stringify({
      runId: "run-1",
      message: secret,
      statedReasons: [{ step: "s", reason: "r", message: secret }],
      stepsRan: [{ step: "s", result: "ok", message: secret }],
      extra: secret,
    });
    await taskClosing("af-t1", value);
    await prClosing("p7", value);

    const pages = await walk(agentA);

    expect(taskOf(pages, "af-t1")?.closingEvents).toHaveLength(1);
    expect(prOf(pages, 7)?.closingEvents).toHaveLength(1);
    expect(JSON.stringify(pages)).not.toContain(secret);
  });

  it("skips malformed closing payloads and drops malformed entries", async () => {
    const bad = [
      null,
      "not json",
      "null",
      "42",
      "[]",
      JSON.stringify({ message: "no run id" }),
      JSON.stringify({ runId: "", message: "empty run id" }),
      JSON.stringify({ runId: 7, message: "numeric run id" }),
    ];
    for (const value of bad) {
      await taskClosing("af-t1", value);
      await prClosing("p7", value);
    }
    const partial = JSON.stringify({
      runId: "run-partial",
      statedReasons: [null, "x", { step: "s" }, { step: "s", reason: "r" }],
      stepsRan: "not-an-array",
    });
    await taskClosing("af-t1", partial, 1);
    await prClosing("p7", partial, 1);

    const pages = await walk(agentA);

    const expected = [
      {
        runId: "run-partial",
        statedReasons: [{ step: "s", reason: "r" }],
        stepsRan: [],
      },
    ];
    expect(taskOf(pages, "af-t1")?.closingEvents).toEqual(expected);
    expect(prOf(pages, 7)?.closingEvents).toEqual(expected);
  });

  it("walks every task then every PR exactly once across small pages", async () => {
    const pages = await walk(agentA, { limit: 2 });
    expect(taskIdsOf(pages)).toEqual(["af-t1", "af-t2", "af-t3"]);
    expect(prKeysOf(pages)).toEqual([
      `${REPO_IN}#7`,
      `${REPO_IN}#8`,
      `${REPO_IN}#9`,
    ]);
    expect(pages.at(-1)?.nextCursor).toBeNull();
    expect(pages.slice(0, -1).every((p) => p.nextCursor !== null)).toBe(true);
  });

  it("selects by since, taskIds and prRefs", async () => {
    const since = await walk(agentA, { since: at(2).toISOString() });
    expect(taskIdsOf(since)).toEqual(["af-t3"]);
    const byTask = await walk(agentA, { taskIds: ["af-t1", "af-t2"] });
    expect(taskIdsOf(byTask)).toEqual(["af-t1", "af-t2"]);
    expect(prKeysOf(byTask)).toEqual([`${REPO_IN}#7`]);
    const byRef = await walk(agentA, { prRefs: [`${REPO_IN}#8`] });
    expect(taskIdsOf(byRef)).toEqual([]);
    expect(prKeysOf(byRef)).toEqual([`${REPO_IN}#8`]);
  });

  it("scopes rows and joined data to the principal's account and repos", async () => {
    const pages = await walk(agentA, {
      taskIds: ["af-t-out-repo", "af-t-other-acct", "af-t1"],
      prRefs: [`${REPO_OUT}#7`],
    });
    expect(taskIdsOf(pages)).toEqual(["af-t1"]);
    expect(prKeysOf(pages)).toEqual([`${REPO_IN}#7`]);
    const none = await walk({ ...agentA, repos: [] });
    expect(taskIdsOf(none)).toEqual([]);
    expect(prKeysOf(none)).toEqual([]);
    const noAccess = await walk({ ...agentA, accountId: "" });
    expect(taskIdsOf(noAccess)).toEqual([]);
  });

  it("an unrestricted principal reads every account; accountId narrows", async () => {
    const all = await walk(SYSTEM_PRINCIPAL);
    expect(taskIdsOf(all)).toHaveLength(5);
    expect(prKeysOf(all)).toHaveLength(5);
    const b = await walk({ ...SYSTEM_PRINCIPAL, accountId: ACCT_B });
    expect(taskIdsOf(b)).toEqual(["af-t-other-acct"]);
    expect(
      b.flatMap((p) => p.tasks).find((t) => t.id === "af-t-other-acct")?.checks,
    ).toHaveLength(1);
  });

  describe("PR run facts", () => {
    /** A PullRequestService whose clock moves one minute per reading. */
    const writer = () => {
      let minute = 100;
      return new PullRequestService(prisma, { now: () => at(minute++) });
    };
    const id = (key: string) => prIds[key] as string;
    const claim = (
      prs: PullRequestService,
      prNumber: number,
      phase: "review" | "patch" | "merge",
      commitSha = "aaa",
    ) =>
      prs.claim(
        SYSTEM_PRINCIPAL,
        {
          repo: REPO_IN,
          prNumber,
          commitSha,
          claimedBy: "agent-af",
          phase,
        },
        ACCT_A,
      );
    const eventsOf = async (prNumber: number) =>
      prOf(await walk(agentA), prNumber)?.lifecycleEvents ?? [];
    const summary = async (prNumber: number) =>
      (await eventsOf(prNumber)).map((e) => [
        e.method,
        e.claimPhase,
        e.commitChanged,
        e.ciFailureChanged,
      ]);

    it("returns one entry per claim, release, patch and complete write", async () => {
      const prs = writer();
      await claim(prs, 9, "review");
      await prs.complete(SYSTEM_PRINCIPAL, id("p9"));
      await claim(prs, 9, "patch");
      await prs.patch(SYSTEM_PRINCIPAL, id("p9"), "bbb", "sig");
      await claim(prs, 9, "patch", "bbb");
      await prs.patch(SYSTEM_PRINCIPAL, id("p9"), "bbb", "sig");
      await claim(prs, 9, "patch", "bbb");
      await prs.patch(SYSTEM_PRINCIPAL, id("p9"), "bbb");

      expect(await summary(9)).toEqual([
        ["claim", "review", false, false],
        ["complete", null, false, false],
        ["claim", "patch", false, false],
        ["patch", null, true, true],
        ["claim", "patch", false, false],
        ["patch", null, false, true],
        ["claim", "patch", false, false],
        ["patch", null, false, false],
      ]);
      const stored = await prisma.pullRequestEvent.findMany({
        where: { prRecordId: id("p9") },
      });
      expect((await eventsOf(9)).map((e) => e.at)).toEqual(
        [...new Set(stored.map((e) => e.at))].sort(),
      );
    });

    it("flags a patch that changes only the CI failure signature", async () => {
      const prs = writer();
      await claim(prs, 9, "patch", "bbb");
      await prs.patch(SYSTEM_PRINCIPAL, id("p9"), "bbb", "sig-a");
      await claim(prs, 9, "patch", "bbb");
      await prs.patch(SYSTEM_PRINCIPAL, id("p9"), "bbb", "sig-b");

      // The count stays 1 across the second patch, so only the signature moves.
      const patchedCount = await prisma.pullRequestEvent.count({
        where: {
          prRecordId: id("p9"),
          method: "patch",
          field: "consecutiveCiFailureCount",
        },
      });
      expect(patchedCount).toBe(1);
      expect((await summary(9))[3]).toEqual(["patch", null, false, true]);
    });

    it("keeps the phase of a claim that wrote no phase event", async () => {
      const prs = writer();
      await claim(prs, 9, "patch");
      await prs.release(SYSTEM_PRINCIPAL, id("p9"));
      await claim(prs, 9, "patch");

      expect(await summary(9)).toEqual([
        ["claim", "patch", false, false],
        ["release", null, false, false],
        ["claim", "patch", false, false],
      ]);
    });

    it("carries the phase forward once an update has cleared it from the record", async () => {
      const prs = writer();
      await claim(prs, 9, "merge");
      await prs.release(SYSTEM_PRINCIPAL, id("p9"));
      await claim(prs, 9, "merge");
      // update() clears the phase without writing events.
      await prs.update(SYSTEM_PRINCIPAL, id("p9"), { state: "merged" });

      expect(await summary(9)).toEqual([
        ["claim", "merge", false, false],
        ["release", null, false, false],
        ["claim", "merge", false, false],
      ]);
    });

    it("identifies a repeat review claim by the reviewState it set", async () => {
      const prs = writer();
      const { record } = await claim(prs, 102, "review");
      await prs.release(SYSTEM_PRINCIPAL, record.id);
      await claim(prs, 102, "review");
      await prs.update(SYSTEM_PRINCIPAL, record.id, { reviewState: "posted" });

      expect(await summary(102)).toEqual([
        ["release", null, false, false],
        ["claim", "review", false, false],
      ]);
    });

    it("reads the phase set at record creation from the record, then from the next phase event", async () => {
      const prs = writer();
      const { record } = await claim(prs, 100, "patch");
      await prs.release(SYSTEM_PRINCIPAL, record.id);
      await claim(prs, 100, "patch");
      expect(await summary(100)).toEqual([
        ["release", null, false, false],
        ["claim", "patch", false, false],
      ]);

      await prs.patch(SYSTEM_PRINCIPAL, record.id, "aaa");
      expect((await summary(100))[1]).toEqual(["claim", "patch", false, false]);
    });

    it("leaves the claim phase null when nothing stored says what it was", async () => {
      const prs = writer();
      const { record } = await claim(prs, 101, "patch");
      await prs.release(SYSTEM_PRINCIPAL, record.id);
      await claim(prs, 101, "patch");
      // The reaper clears the claim and phase without writing events.
      await prs.reapStaleClaims(SYSTEM_PRINCIPAL, at(10_000).toISOString());

      expect((await summary(101))[1]).toEqual(["claim", null, false, false]);
    });

    it("includes claimNext claims", async () => {
      await prisma.pullRequest.update({
        where: { id: id("p9") },
        data: { reviewState: "posted" },
      });
      await prisma.pullRequest.updateMany({
        where: { id: { not: id("p9") } },
        data: { state: "closed" },
      });
      await writer().claimNext(SYSTEM_PRINCIPAL, {
        agentId: "agent-af",
        maxConcurrent: 1,
      });

      expect(await summary(9)).toEqual([["claimNext", "patch", false, false]]);
    });

    const finding = (
      key: string,
      source: "review" | "patch",
      disposition: "resolved" | "rejected",
      minutes: number,
    ) =>
      prisma.prFinding.create({
        data: {
          prRecordId: id(key),
          ref: `ref-${minutes}`,
          source,
          disposition,
          evidence: "SECRET-EVIDENCE",
          at: at(minutes).toISOString(),
        },
      });

    const outcome = (
      key: string,
      passKey: string,
      reviewerType: string,
      privateScanStatus: string | null,
    ) =>
      prisma.reviewerOutcome.create({
        data: {
          accountId: ACCT_A,
          prRecordId: id(key),
          repo: REPO_IN,
          passKey,
          reviewerType,
          returnedCount: 0,
          survivedCount: 0,
          postedCount: 0,
          verdict: "APPROVE",
          totalFindings: 0,
          privateScanStatus,
        },
      });

    it("returns only patch-source resolved findings, time only", async () => {
      await finding("p9", "patch", "resolved", 2);
      await finding("p9", "patch", "resolved", 1);
      await finding("p9", "patch", "rejected", 3);
      await finding("p9", "review", "resolved", 4);

      const pages = await walk(agentA);
      expect(prOf(pages, 9)?.resolvedFindings).toEqual([
        { at: at(1).toISOString() },
        { at: at(2).toISOString() },
      ]);
      expect(prOf(pages, 8)?.resolvedFindings).toEqual([]);
      expect(JSON.stringify(pages)).not.toContain("SECRET-EVIDENCE");
    });

    it("returns the distinct non-empty private scan statuses of all passes", async () => {
      await outcome("p9", "commit:a", "one", "clean");
      await outcome("p9", "commit:a", "two", "clean");
      await outcome("p9", "commit:b", "one", "failed");
      await outcome("p9", "commit:c", "one", null);
      await outcome("p9", "commit:d", "one", "");

      const pages = await walk(agentA);
      expect(prOf(pages, 9)?.privateScanStatuses).toEqual(["clean", "failed"]);
      expect(prOf(pages, 8)?.privateScanStatuses).toEqual([]);
    });

    it("scopes events, findings and scan statuses like the PR row", async () => {
      for (const key of ["p-out-repo", "p-other-acct"]) {
        await prEvent(key, "claimedBy", "claim", "agent-x");
        await finding(key, "patch", "resolved", 5);
        await outcome(key, "commit:a", "one", "leaked");
      }

      const pages = await walk(agentA);
      expect(prKeysOf(pages).sort()).toEqual([
        `${REPO_IN}#7`,
        `${REPO_IN}#8`,
        `${REPO_IN}#9`,
      ]);
      const rows = pages.flatMap((p) => p.prs);
      expect(rows.flatMap((r) => r.resolvedFindings)).toEqual([]);
      expect(rows.flatMap((r) => r.privateScanStatuses)).toEqual([]);
      // Only the seeded in-scope patch-method event of #7 is left.
      expect(
        rows.flatMap((r) => r.lifecycleEvents.map((e) => e.method)),
      ).toEqual(["patch"]);
    });
  });
});
