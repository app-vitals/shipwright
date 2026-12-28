/**
 * task-store/src/task-caused-by-pr.integration.test.ts
 *
 * quality-recording 7.1 (real Postgres): Task.causedByPr is stored on create,
 * first write wins on update, and the PR read's linkedDefects counts
 * non-cancelled tasks naming that PR - never a task for its own PR.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { assertTaskFieldTypes } from "./routes/tasks.ts";
import { TaskService } from "./task-service.ts";
import { TEST_PRINCIPAL } from "./test-principal.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

describeOrSkip("task causedByPr / PR linkedDefects (integration)", () => {
  let prisma: PrismaClient;
  let tasks: TaskService;
  let prs: PullRequestService;

  async function clean() {
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    tasks = new TaskService(prisma);
    prs = new PullRequestService(prisma);
    await clean();
  });
  afterEach(async () => {
    await clean();
    await prisma.$disconnect();
  });

  const mk = (
    id: string,
    { accountId = DEFAULT_ACCOUNT_ID, ...extra }: Record<string, unknown> = {},
  ) =>
    tasks.create(
      TEST_PRINCIPAL,
      { id, title: id, status: "pending", ...extra } as never,
      { accountOverride: accountId as string },
    );

  async function pr(
    prNumber = 12,
    repo = "org/repo",
    accountId = DEFAULT_ACCOUNT_ID,
  ) {
    return prisma.pullRequest.create({
      data: { accountId, repo, prNumber },
    });
  }

  it("stores causedByPr on create and the PR read reports linkedDefects 1", async () => {
    const row = await pr();
    const t = await mk("d1", { causedByPr: "org/repo#12" });
    expect(t.causedByPr).toBe("org/repo#12");
    const read = await prs.get(SYSTEM_PRINCIPAL, row.id, {
      withLinkedDefects: true,
    });
    expect(read?.linkedDefects).toBe(1);
  });

  it("linkedDefects is 0 with no linking tasks, and absent unless requested", async () => {
    const row = await pr();
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, row.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(0);
    expect(await prs.get(SYSTEM_PRINCIPAL, row.id)).not.toHaveProperty(
      "linkedDefects",
    );
  });

  it("does not count cancelled tasks", async () => {
    const row = await pr();
    await mk("d1", { causedByPr: "org/repo#12" });
    await mk("d2", { causedByPr: "org/repo#12", status: "cancelled" });
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, row.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(1);
  });

  it("does not count a task for its own PR", async () => {
    const row = await pr();
    await mk("own", { causedByPr: "org/repo#12", repo: "org/repo", pr: 12 });
    await mk("other-pr", {
      causedByPr: "org/repo#12",
      repo: "org/repo",
      pr: 13,
    });
    await mk("other-repo", {
      causedByPr: "org/repo#12",
      repo: "org/else",
      pr: 12,
    });
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, row.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(2);
  });

  it("does not count tasks naming a different PR", async () => {
    const row = await pr();
    await mk("x", { causedByPr: "org/repo#99" });
    await mk("y", { causedByPr: "org/other#12" });
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, row.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(0);
  });

  it("scopes linkedDefects per account: another account's task never counts", async () => {
    const OTHER_ACCOUNT_ID = "acct-other";
    const mine = await pr(12, "org/repo", DEFAULT_ACCOUNT_ID);
    const theirs = await pr(12, "org/repo", OTHER_ACCOUNT_ID);
    await mk("other-acct-defect", {
      accountId: OTHER_ACCOUNT_ID,
      causedByPr: "org/repo#12",
    });

    // Single-PR read: the same repo#number in the default account reads 0,
    // the second account's PR reads 1.
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, mine.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(0);
    expect(
      (await prs.get(SYSTEM_PRINCIPAL, theirs.id, { withLinkedDefects: true }))
        ?.linkedDefects,
    ).toBe(1);

    // Batched list read spanning both accounts: one query covers both rows,
    // so the per-account count key is what keeps them apart.
    const { prs: rows } = await prs.list(SYSTEM_PRINCIPAL, {
      withLinkedDefects: true,
    });
    const by = Object.fromEntries(
      rows.map((r) => [r.accountId, r.linkedDefects]),
    );
    expect(by).toEqual({ [DEFAULT_ACCOUNT_ID]: 0, [OTHER_ACCOUNT_ID]: 1 });
  });

  it("list reports linkedDefects per PR", async () => {
    await pr(12);
    await pr(13);
    await mk("a", { causedByPr: "org/repo#12" });
    await mk("b", { causedByPr: "org/repo#12" });
    const { prs: rows } = await prs.list(SYSTEM_PRINCIPAL, {
      withLinkedDefects: true,
    });
    const by = Object.fromEntries(
      rows.map((r) => [r.prNumber, r.linkedDefects]),
    );
    expect(by).toEqual({ 12: 2, 13: 0 });
  });

  it("first write wins: updating an already-set causedByPr leaves it unchanged", async () => {
    await mk("d1", { causedByPr: "org/repo#12" });
    const u = await tasks.update(SYSTEM_PRINCIPAL, "d1", {
      causedByPr: "org/repo#99",
    } as never);
    expect(u.causedByPr).toBe("org/repo#12");
    const n = await tasks.update(SYSTEM_PRINCIPAL, "d1", {
      causedByPr: null,
    } as never);
    expect(n.causedByPr).toBe("org/repo#12");
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "d1" } })).causedByPr,
    ).toBe("org/repo#12");
  });

  it("an unset causedByPr can be set once by update, other fields still update", async () => {
    await mk("d1");
    const u = await tasks.update(SYSTEM_PRINCIPAL, "d1", {
      causedByPr: "org/repo#12",
      title: "renamed",
    } as never);
    expect(u.causedByPr).toBe("org/repo#12");
    expect(u.title).toBe("renamed");
    const again = await tasks.update(SYSTEM_PRINCIPAL, "d1", {
      causedByPr: "org/repo#13",
      title: "again",
    } as never);
    expect(again.causedByPr).toBe("org/repo#12");
    expect(again.title).toBe("again");
  });

  it("bulk create stores causedByPr", async () => {
    await tasks.bulk(
      TEST_PRINCIPAL,
      [
        {
          id: "b1",

          title: "b1",
          status: "pending",
          causedByPr: "org/repo#12",
        } as never,
      ],
      undefined,
      { accountOverride: DEFAULT_ACCOUNT_ID },
    );
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "b1" } })).causedByPr,
    ).toBe("org/repo#12");
  });

  it("a malformed causedByPr is rejected before any write, leaving the DB untouched", async () => {
    await mk("d1", { causedByPr: "org/repo#12" });
    for (const bad of ["org/repo", "org/repo#0", "x#1", "org/repo#1a", 5]) {
      const body = { id: "d2", title: "d2", causedByPr: bad };
      expect(() => assertTaskFieldTypes(body)).toThrow("org/repo#number");
      // The route validates before it calls the service, so nothing is written.
    }
    expect(await prisma.task.findUnique({ where: { id: "d2" } })).toBeNull();
    expect(
      (await prisma.task.findUniqueOrThrow({ where: { id: "d1" } })).causedByPr,
    ).toBe("org/repo#12");
    expect(await prisma.task.count()).toBe(1);
  });
});
