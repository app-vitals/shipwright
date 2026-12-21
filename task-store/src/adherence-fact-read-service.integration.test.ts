/**
 * task-store/src/adherence-fact-read-service.integration.test.ts
 *
 * AdherenceFactReadService against a real Postgres DB:
 *   - tasks carry their verification checks and PR records their gate events,
 *     joined server-side
 *   - a cursor walk returns every task then every PR exactly once
 *   - taskIds / prRefs / since select as documented
 *   - the Principal's account and repos scope tasks, PRs and the joined rows
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import {
  AdherenceFactReadService,
  type AdherenceFactResult,
} from "./adherence-fact-read-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";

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

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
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
});
