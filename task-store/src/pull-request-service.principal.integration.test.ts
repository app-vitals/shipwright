/**
 * task-store/src/pull-request-service.principal.integration.test.ts
 *
 * The PR access rule lives in PullRequestService: list, get, update, patch and
 * listCiResults take a Principal. Against a real Postgres DB, for each method:
 *   - a PR whose repo is outside the principal's repo scope -> masking 404
 *   - a PR in another account -> the same masking 404
 *   - an admin (unrestricted) principal and an in-scope principal succeed
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import {
  assertCanAccessPullRequest,
  type Principal,
  SYSTEM_PRINCIPAL,
} from "./access-policy.ts";
import { NotFoundError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const REPO_IN = "org/in-scope";
const REPO_OUT = "org/out-of-scope";
const ACCT_A = "acct-a";
const ACCT_B = "acct-b";

const agentA: Principal = {
  agentId: "agent-1",
  repos: [REPO_IN],
  accountId: ACCT_A,
};

describe("assertCanAccessPullRequest", () => {
  it("masks out-of-scope repo and other-account PRs as 'pr not found'", () => {
    const ok = { repo: REPO_IN, accountId: ACCT_A };
    expect(() => assertCanAccessPullRequest(agentA, ok)).not.toThrow();
    expect(() =>
      assertCanAccessPullRequest(agentA, { ...ok, repo: REPO_OUT }),
    ).toThrow(new NotFoundError("pr not found"));
    expect(() =>
      assertCanAccessPullRequest(agentA, { ...ok, accountId: ACCT_B }),
    ).toThrow(new NotFoundError("pr not found"));
    expect(() =>
      assertCanAccessPullRequest({ ...agentA, repos: [] }, ok),
    ).toThrow(NotFoundError);
    expect(() =>
      assertCanAccessPullRequest(SYSTEM_PRINCIPAL, ok),
    ).not.toThrow();
  });
});

describeOrSkip("PullRequestService Principal access (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  let inScope: string;
  let outOfScope: string;
  let otherAccount: string;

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
    };
    inScope = (
      await prisma.pullRequest.create({
        data: { ...base, accountId: ACCT_A, repo: REPO_IN, prNumber: 1 },
      })
    ).id;
    outOfScope = (
      await prisma.pullRequest.create({
        data: { ...base, accountId: ACCT_A, repo: REPO_OUT, prNumber: 2 },
      })
    ).id;
    otherAccount = (
      await prisma.pullRequest.create({
        data: { ...base, accountId: ACCT_B, repo: REPO_IN, prNumber: 3 },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  const masked = (fn: () => Promise<unknown>) =>
    expect(fn()).rejects.toThrow(new NotFoundError("pr not found"));

  describe("get", () => {
    it("returns an in-scope PR", async () => {
      expect((await service.get(agentA, inScope))?.id).toBe(inScope);
    });
    it("masks an out-of-scope repo", async () => {
      await masked(() => service.get(agentA, outOfScope));
    });
    it("masks another account's PR", async () => {
      await masked(() => service.get(agentA, otherAccount));
    });
    it("returns null for a missing id", async () => {
      expect(await service.get(agentA, "nope")).toBeNull();
    });
    it("lets an admin read any PR", async () => {
      for (const id of [inScope, outOfScope, otherAccount]) {
        expect((await service.get(SYSTEM_PRINCIPAL, id))?.id).toBe(id);
      }
    });
    it("an admin narrowed to an account only sees that account", async () => {
      const narrowed = { ...SYSTEM_PRINCIPAL, accountId: ACCT_B };
      expect((await service.get(narrowed, otherAccount))?.id).toBe(
        otherAccount,
      );
      await masked(() => service.get(narrowed, inScope));
    });
  });

  describe("list", () => {
    const ids = async (p: Principal, f = {}) =>
      (await service.list(p, f)).prs.map((r) => r.id).sort();

    it("returns only in-scope, own-account PRs", async () => {
      expect(await ids(agentA)).toEqual([inScope]);
    });
    it("an out-of-scope repo filter yields an empty list", async () => {
      expect(await ids(agentA, { repo: REPO_OUT })).toEqual([]);
    });
    it("admin sees every PR", async () => {
      expect(await ids(SYSTEM_PRINCIPAL)).toEqual(
        [inScope, outOfScope, otherAccount].sort(),
      );
    });
    it("admin account narrowing restricts to that account", async () => {
      expect(await ids({ ...SYSTEM_PRINCIPAL, accountId: ACCT_B })).toEqual([
        otherAccount,
      ]);
    });
    it("admin repos narrowing restricts to those repos", async () => {
      expect(
        await ids(SYSTEM_PRINCIPAL, { reposNarrowing: [REPO_OUT] }),
      ).toEqual([outOfScope]);
      expect(await ids(SYSTEM_PRINCIPAL, { reposNarrowing: [] })).toEqual([]);
    });
    it("an empty repo scope matches nothing", async () => {
      expect(await ids({ ...agentA, repos: [] })).toEqual([]);
    });
  });

  describe("update", () => {
    it("updates an in-scope PR", async () => {
      const r = await service.update(agentA, inScope, { staged: true });
      expect(r.staged).toBe(true);
    });
    it("masks an out-of-scope repo and leaves the row untouched", async () => {
      await masked(() => service.update(agentA, outOfScope, { staged: true }));
      expect(
        (await prisma.pullRequest.findUnique({ where: { id: outOfScope } }))
          ?.staged,
      ).toBe(false);
    });
    it("masks another account's PR", async () => {
      await masked(() =>
        service.update(agentA, otherAccount, { staged: true }),
      );
    });
    it("masks a missing PR", async () => {
      await masked(() => service.update(agentA, "nope", { staged: true }));
    });
    it("lets an admin update any PR", async () => {
      const r = await service.update(SYSTEM_PRINCIPAL, otherAccount, {
        staged: true,
      });
      expect(r.staged).toBe(true);
    });
  });

  describe("patch", () => {
    it("patches an in-scope PR", async () => {
      const r = await service.patch(agentA, inScope);
      expect(r.patchCycles).toBe(1);
    });
    it("masks an out-of-scope repo and leaves the row untouched", async () => {
      await masked(() => service.patch(agentA, outOfScope));
      expect(
        (await prisma.pullRequest.findUnique({ where: { id: outOfScope } }))
          ?.patchCycles,
      ).toBe(0);
    });
    it("masks another account's PR", async () => {
      await masked(() => service.patch(agentA, otherAccount));
    });
    it("lets an admin patch any PR", async () => {
      const r = await service.patch(SYSTEM_PRINCIPAL, outOfScope);
      expect(r.patchCycles).toBe(1);
    });
  });

  describe("listCiResults", () => {
    it("returns results for an in-scope PR", async () => {
      expect(await service.listCiResults(agentA, inScope)).toEqual([]);
    });
    it("masks an out-of-scope repo", async () => {
      await masked(() => service.listCiResults(agentA, outOfScope));
    });
    it("masks another account's PR", async () => {
      await masked(() => service.listCiResults(agentA, otherAccount));
    });
    it("masks a missing PR", async () => {
      await masked(() => service.listCiResults(agentA, "nope"));
    });
    it("lets an admin read any PR's results", async () => {
      expect(
        await service.listCiResults(SYSTEM_PRINCIPAL, otherAccount),
      ).toEqual([]);
    });
  });
});
