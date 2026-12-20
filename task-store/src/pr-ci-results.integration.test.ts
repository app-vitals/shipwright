/**
 * task-store/src/pr-ci-results.integration.test.ts
 *
 * CI workflow results stored through PATCH /prs/:id against a real Postgres
 * DB: idempotent upserts, the stored verdict, the PR-level base-red result and
 * the checked-at completeness stamp, plus the ?ciChecked filter and the read
 * route. Older callers sending none of the new fields still succeed.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { CiResultInput } from "./ci-results.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO = "org/ci";

function result(overrides: Partial<CiResultInput> = {}): CiResultInput {
  return {
    commitSha: "merge111",
    workflowName: "CI",
    phase: "post_merge",
    firstConclusion: "success",
    finalConclusion: "success",
    attemptCount: 1,
    ...overrides,
  };
}

describeOrSkip("PR CI results (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  async function seed(prNumber: number, accountId = DEFAULT_ACCOUNT_ID) {
    return prisma.pullRequest.create({
      data: { accountId, repo: REPO, prNumber, state: "merged" },
    });
  }

  async function rows(prId: string) {
    return prisma.ciCheckResult.findMany({
      where: { prRecordId: prId },
      orderBy: { workflowName: "asc" },
    });
  }

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.ciCheckResult.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  it("sending the same results twice stores one row per repo, commit and workflow", async () => {
    const pr = await seed(1);
    const batch = [result(), result({ workflowName: "Lint" })];
    await service.update(SYSTEM_PRINCIPAL, pr.id, { ciResults: batch });
    await service.update(SYSTEM_PRINCIPAL, pr.id, { ciResults: batch });
    expect(await rows(pr.id)).toHaveLength(2);
    expect(await prisma.ciCheckResult.count()).toBe(2);
  });

  it("a later send updates the stored row in place", async () => {
    const pr = await seed(2);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [result({ firstConclusion: null, finalConclusion: null })],
    });
    await service.update(SYSTEM_PRINCIPAL, pr.id, { ciResults: [result()] });
    const [row] = await rows(pr.id);
    expect(row.finalConclusion).toBe("success");
    expect(await prisma.ciCheckResult.count()).toBe(1);
  });

  it("the same commit and workflow in another account is a separate row", async () => {
    const a = await seed(3);
    const b = await seed(4, "other-account");
    await service.update(SYSTEM_PRINCIPAL, a.id, { ciResults: [result()] });
    await service.update(SYSTEM_PRINCIPAL, b.id, { ciResults: [result()] });
    expect(await prisma.ciCheckResult.count()).toBe(2);
    expect((await rows(b.id))[0].accountId).toBe("other-account");
  });

  it("stores fail-then-pass with both outcomes and verdict flake", async () => {
    const pr = await seed(5);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [
        result({
          firstConclusion: "failure",
          finalConclusion: "success",
          attemptCount: 2,
        }),
      ],
    });
    const [row] = await rows(pr.id);
    expect(row.firstConclusion).toBe("failure");
    expect(row.finalConclusion).toBe("success");
    expect(row.attemptCount).toBe(2);
    expect(row.verdict).toBe("flake");
  });

  it("a multi-job workflow with one failed job is one result carrying the job name", async () => {
    const pr = await seed(6);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [
        result({
          firstConclusion: "failure",
          finalConclusion: "failure",
          failedJobNames: ["unit-tests"],
        }),
      ],
    });
    const stored = await rows(pr.id);
    expect(stored).toHaveLength(1);
    expect(stored[0].failedJobNames).toEqual(["unit-tests"]);
    expect(stored[0].verdict).toBe("unknown");
  });

  it("stores an optional classification", async () => {
    const pr = await seed(7);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [
        result({
          firstConclusion: "failure",
          finalConclusion: "failure",
          classification: "infra-flake",
        }),
      ],
    });
    expect((await rows(pr.id))[0].classification).toBe("infra-flake");
  });

  it("marks the PR red after merge for a real or unknown post-merge failure", async () => {
    const real = await seed(8);
    await service.update(SYSTEM_PRINCIPAL, real.id, {
      ciResults: [
        result({
          firstConclusion: "failure",
          finalConclusion: "failure",
          attemptCount: 2,
        }),
      ],
    });
    const unknown = await seed(9);
    await service.update(SYSTEM_PRINCIPAL, unknown.id, {
      ciResults: [
        result({ firstConclusion: "failure", finalConclusion: "failure" }),
      ],
    });
    for (const id of [real.id, unknown.id]) {
      const pr = await service.get(SYSTEM_PRINCIPAL, id);
      expect(pr?.ciBaseRed).toBe(true);
      expect(pr?.ciCheckedAt).not.toBeNull();
    }
  });

  it("does not mark the PR red when the only failure is a flake or a pre-merge failure", async () => {
    const flake = await seed(10);
    await service.update(SYSTEM_PRINCIPAL, flake.id, {
      ciResults: [
        result({
          firstConclusion: "failure",
          finalConclusion: "success",
          attemptCount: 2,
        }),
      ],
    });
    const pre = await seed(11);
    await service.update(SYSTEM_PRINCIPAL, pre.id, {
      ciResults: [
        result({
          phase: "pre_merge",
          firstConclusion: "failure",
          finalConclusion: "failure",
        }),
      ],
    });
    for (const id of [flake.id, pre.id]) {
      const pr = await service.get(SYSTEM_PRINCIPAL, id);
      expect(pr?.ciBaseRed).toBe(false);
      expect(pr?.ciCheckedAt).not.toBeNull();
    }
  });

  it("a PR with no runs records no CI and is not red", async () => {
    const pr = await seed(12);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { ciResults: [] });
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.ciBaseRed).toBe(false);
    expect(read?.ciCheckedAt).not.toBeNull();
    expect(await rows(pr.id)).toHaveLength(0);
  });

  it("a pending run is stored pending and leaves the PR result provisional", async () => {
    const pr = await seed(13);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [
        result({ firstConclusion: null, finalConclusion: null }),
        result({ workflowName: "Lint" }),
      ],
    });
    const [ci] = await rows(pr.id);
    expect(ci.finalConclusion).toBeNull();
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.ciBaseRed).toBeNull();
    expect(read?.ciCheckedAt).toBeNull();
  });

  it("completes the PR once every run is terminal", async () => {
    const pr = await seed(14);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [result({ firstConclusion: null, finalConclusion: null })],
    });
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [
        result({ firstConclusion: "failure", finalConclusion: "failure" }),
      ],
    });
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.ciBaseRed).toBe(true);
    expect(read?.ciCheckedAt).not.toBeNull();
  });

  it("ciFinalize completes the PR with a run still pending, which is not a block", async () => {
    const pr = await seed(15);
    await service.update(SYSTEM_PRINCIPAL, pr.id, {
      ciResults: [result({ firstConclusion: null, finalConclusion: null })],
      ciFinalize: true,
    });
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.ciBaseRed).toBe(false);
    expect(read?.ciCheckedAt).not.toBeNull();
    expect((await rows(pr.id))[0].finalConclusion).toBeNull();
  });

  it("an update with none of the new fields leaves the CI columns alone", async () => {
    const pr = await seed(16);
    await service.update(SYSTEM_PRINCIPAL, pr.id, { commitsAtOpen: 2 });
    const read = await service.get(SYSTEM_PRINCIPAL, pr.id);
    expect(read?.ciBaseRed).toBeNull();
    expect(read?.ciCheckedAt).toBeNull();
  });

  it("list ?ciChecked=false returns only merged PRs not yet complete", async () => {
    const open = await seed(17);
    const done = await seed(18);
    await service.update(SYSTEM_PRINCIPAL, done.id, { ciResults: [] });
    const unchecked = await service.list(SYSTEM_PRINCIPAL, {
      state: "merged",
      ciChecked: false,
    });
    expect(unchecked.prs.map((p) => p.id)).toEqual([open.id]);
    const checked = await service.list(SYSTEM_PRINCIPAL, {
      state: "merged",
      ciChecked: true,
    });
    expect(checked.prs.map((p) => p.id)).toEqual([done.id]);
  });

  it("PATCH and GET over HTTP write and read the results", async () => {
    const pr = await seed(19);
    const tokenService = new TaskTokenService(prisma);
    const rawToken = (
      await tokenService.create(SYSTEM_PRINCIPAL, "ci-results-integration")
    ).rawToken;
    const app = createTaskStoreApp({
      taskService: new TaskService(prisma),
      tokenService,
      pullRequestService: service,
      sessionService: new SessionService(prisma),
    });
    const headers = {
      Authorization: `Bearer ${rawToken}`,
      "Content-Type": "application/json",
    };
    const body = JSON.stringify({ ciResults: [result()] });
    for (let i = 0; i < 2; i++) {
      const patched = await app.request(`/prs/${pr.id}`, {
        method: "PATCH",
        headers,
        body,
      });
      expect(patched.status).toBe(200);
      const json = (await patched.json()) as Record<string, unknown>;
      expect(json.ciBaseRed).toBe(false);
      expect(json.ciCheckedAt).toBeTruthy();
    }
    const got = (await (
      await app.request(`/prs/${pr.id}/ci-results`, { headers })
    ).json()) as { results: Array<Record<string, unknown>> };
    expect(got.results).toHaveLength(1);
    expect(got.results[0].workflowName).toBe("CI");

    const bad = await app.request(`/prs/${pr.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ ciResults: [{ workflowName: "x" }] }),
    });
    expect(bad.status).toBe(400);
  });
});
