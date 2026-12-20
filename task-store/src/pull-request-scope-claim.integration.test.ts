/**
 * task-store/src/pull-request-scope-claim.integration.test.ts
 *
 * service-layer-consolidation-3.1: the PR repo-scope, claim-pinning, claim-next
 * scoping and no-access-account rules live in PullRequestService and take a
 * required Principal. Covers, against a real Postgres DB:
 *   - claimAs(): out-of-scope repo → 400 and no row written; claimedBy is
 *     pinned to the agent principal; the system principal must supply it
 *   - censusAs()/getCensusCursorAs(): out-of-scope repo → 403 (nothing written),
 *     bad format → 400
 *   - claimNextAs(): agent principal only claims in-scope PRs and its own id
 *   - no-access-account principal is refused (403)
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const IN_SCOPE = "org/in-scope";
const OUT_OF_SCOPE = "org/out-of-scope";
const ACCOUNT = "acct-a";

const agent: Principal = {
  agentId: "agent-1",
  repos: [IN_SCOPE],
  accountId: ACCOUNT,
};
const noAccessAgent: Principal = {
  agentId: "agent-1",
  repos: [],
  accountId: "",
};

const claimInput = (repo: string, extra = {}) => ({
  repo,
  prNumber: 1,
  commitSha: "sha-1",
  ...extra,
});

describeOrSkip("PullRequestService scope and claim rules (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
  });

  afterEach(async () => {
    await prisma.$disconnect();
  });

  describe("claimAs", () => {
    it("rejects an out-of-scope repo with 400 and writes nothing", async () => {
      const err = await service
        .claimAs(agent, claimInput(OUT_OF_SCOPE), () => ACCOUNT)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err.message).toBe(
        `repo '${OUT_OF_SCOPE}' is not in this agent's scope`,
      );
      expect(await prisma.pullRequest.count()).toBe(0);
    });

    it("rejects a malformed repo with 400", async () => {
      const err = await service
        .claimAs(SYSTEM_PRINCIPAL, claimInput("not-a-repo"), () => ACCOUNT)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err.message).toBe("repo 'not-a-repo' must be in org/repo format");
    });

    it("pins claimedBy to the agent principal, ignoring the supplied value", async () => {
      const { status, record } = await service.claimAs(
        agent,
        claimInput(IN_SCOPE, { claimedBy: "someone-else" }),
        () => ACCOUNT,
      );
      expect(status).toBe(201);
      expect(record.claimedBy).toBe("agent-1");
    });

    it("requires claimedBy from the system principal and uses it", async () => {
      const err = await service
        .claimAs(SYSTEM_PRINCIPAL, claimInput(IN_SCOPE), () => ACCOUNT)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err.message).toBe("claimedBy is required");

      const { record } = await service.claimAs(
        SYSTEM_PRINCIPAL,
        claimInput(IN_SCOPE, { claimedBy: "admin-chosen" }),
        () => ACCOUNT,
      );
      expect(record.claimedBy).toBe("admin-chosen");
    });

    it("system principal may claim any repo", async () => {
      const { status } = await service.claimAs(
        SYSTEM_PRINCIPAL,
        claimInput(OUT_OF_SCOPE, { claimedBy: "admin" }),
        () => ACCOUNT,
      );
      expect(status).toBe(201);
    });

    it("resolves the account only after scope and claimedBy checks pass", async () => {
      let resolved = false;
      const resolve = () => {
        resolved = true;
        return ACCOUNT;
      };
      await service
        .claimAs(agent, claimInput(OUT_OF_SCOPE), resolve)
        .catch(() => {});
      await service
        .claimAs(SYSTEM_PRINCIPAL, claimInput(IN_SCOPE), resolve)
        .catch(() => {});
      expect(resolved).toBe(false);
    });
  });

  describe("census scope", () => {
    const entry = (repo: string) => ({ repo, prNumber: 7 });

    it("censusAs: out-of-scope entry is 403 and the whole batch writes nothing", async () => {
      const err = await service
        .censusAs(agent, [entry(IN_SCOPE), entry(OUT_OF_SCOPE)], ACCOUNT)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect(err.message).toBe(
        `repo '${OUT_OF_SCOPE}' is not in this agent's scope`,
      );
      expect(await prisma.pullRequest.count()).toBe(0);
    });

    it("censusAs: malformed repo is 400, in-scope repo and system principal succeed", async () => {
      const bad = await service
        .censusAs(agent, [entry("nope")], ACCOUNT)
        .catch((e) => e);
      expect(bad).toBeInstanceOf(BadRequestError);

      const ok = await service.censusAs(agent, [entry(IN_SCOPE)], ACCOUNT);
      expect(ok).toHaveLength(1);
      const sys = await service.censusAs(
        SYSTEM_PRINCIPAL,
        [entry(OUT_OF_SCOPE)],
        ACCOUNT,
      );
      expect(sys).toHaveLength(1);
    });

    it("getCensusCursorAs: out-of-scope repo is 403, in-scope returns the cursor", async () => {
      const err = await service
        .getCensusCursorAs(agent, OUT_OF_SCOPE, ACCOUNT)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect(await service.getCensusCursorAs(agent, IN_SCOPE, ACCOUNT)).toBe(
        null,
      );
    });
  });

  describe("claimNextAs", () => {
    it("agent principal claims only in-scope PRs as itself", async () => {
      await prisma.pullRequest.create({
        data: {
          accountId: ACCOUNT,
          repo: OUT_OF_SCOPE,
          prNumber: 1,
          state: "open",
          reviewState: "pending",
          createdAt: new Date("2020-01-01"),
        },
      });
      await prisma.pullRequest.create({
        data: {
          accountId: ACCOUNT,
          repo: IN_SCOPE,
          prNumber: 2,
          state: "open",
          reviewState: "pending",
        },
      });
      const result = await service.claimNextAs(
        agent,
        { agentId: "ignored", maxConcurrent: 1 },
        ACCOUNT,
      );
      expect(result?.pr.repo).toBe(IN_SCOPE);
      expect(result?.pr.claimedBy).toBe("agent-1");
    });

    it("system principal must name the agent and is unscoped", async () => {
      const err = await service
        .claimNextAs(SYSTEM_PRINCIPAL, { maxConcurrent: 1 }, null)
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestError);
      expect(err.message).toBe("agentId is required");

      await prisma.pullRequest.create({
        data: {
          accountId: ACCOUNT,
          repo: OUT_OF_SCOPE,
          prNumber: 1,
          state: "open",
          reviewState: "pending",
        },
      });
      const result = await service.claimNextAs(
        SYSTEM_PRINCIPAL,
        { agentId: "admin-agent", maxConcurrent: 1 },
        null,
      );
      expect(result?.pr.claimedBy).toBe("admin-agent");
    });
  });

  describe("no-access account", () => {
    it("is refused with 403 by every principal-aware entry point", async () => {
      expect(() => service.assertAccountAccess(noAccessAgent)).toThrow(
        ForbiddenError,
      );
      const calls = [
        service.claimNextAs(noAccessAgent, { maxConcurrent: 1 }, ""),
        service.censusAs(noAccessAgent, [], ACCOUNT),
        service.getCensusCursorAs(noAccessAgent, IN_SCOPE, ACCOUNT),
      ];
      for (const call of calls) {
        const err = await call.catch((e) => e);
        expect(err).toBeInstanceOf(ForbiddenError);
        expect(err.message).toBe("account scope unavailable");
      }
    });
  });
});
