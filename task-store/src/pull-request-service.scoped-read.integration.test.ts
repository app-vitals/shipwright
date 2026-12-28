/**
 * PullRequestService.get with the admin-only scopeRepos: a PR is visible iff
 * its repo is in scopeRepos; out-of-scope returns the same masking 404 as a
 * cross-scope PR; empty scope matches nothing; agent principals get a 400.
 * Real Postgres; skipped without DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError, NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_A = "org/a";
const REPO_B = "org/b";
const agent: Principal = {
  agentId: "agent-1",
  repos: [REPO_A],
  accountId: "acct-a",
};

describeOrSkip("PullRequestService.get scopeRepos (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  let idA: string;
  let idB: string;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    await prisma.ciCheckResult.deleteMany();
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    service = new PullRequestService(prisma);
    const base = {
      state: "open" as const,
      reviewState: "pending" as const,
      accountId: "acct-a",
    };
    idA = (
      await prisma.pullRequest.create({
        data: { ...base, repo: REPO_A, prNumber: 1 },
      })
    ).id;
    idB = (
      await prisma.pullRequest.create({
        data: { ...base, repo: REPO_B, prNumber: 2 },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const masked = (id: string, scopeRepos: string[]) =>
    expect(service.get(SYSTEM_PRINCIPAL, id, { scopeRepos })).rejects.toThrow(
      new NotFoundError("pr not found"),
    );

  it("visible when the repo is in scopeRepos", async () => {
    const pr = await service.get(SYSTEM_PRINCIPAL, idA, {
      scopeRepos: [REPO_A],
    });
    expect(pr?.id).toBe(idA);
  });

  it("out of scope is the masking 404", async () => {
    await masked(idB, [REPO_A]);
  });

  it("empty scope matches nothing, as on the list", async () => {
    await masked(idA, []);
    const list = await service.list(SYSTEM_PRINCIPAL, { reposNarrowing: [] });
    expect(list.prs).toEqual([]);
  });

  it("a missing id stays null under a scope", async () => {
    expect(
      await service.get(SYSTEM_PRINCIPAL, "nope", { scopeRepos: [REPO_A] }),
    ).toBeNull();
  });

  it("without scopeRepos the read is unchanged", async () => {
    expect((await service.get(SYSTEM_PRINCIPAL, idB))?.id).toBe(idB);
  });

  it("an agent principal sending scopeRepos is a 400", async () => {
    await expect(
      service.get(agent, idA, { scopeRepos: [REPO_A] }),
    ).rejects.toThrow(BadRequestError);
  });
});
