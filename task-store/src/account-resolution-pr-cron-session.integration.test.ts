/**
 * task-store/src/account-resolution-pr-cron-session.integration.test.ts
 *
 * The pull-request, system-cron and session services own account resolution
 * (routes pass only the Principal and, for writes, an admin override). Covers
 * agent scope (own account stamped/pinned, client override ignored, no-access
 * 403), the admin override (explicit override over the principal's
 * `?accountId=`), and the ambiguous-account 422 for an admin with no account,
 * against a real Postgres DB. Plan-document account choice across repos is
 * covered by session-plan-account-stamping.integration.test.ts.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST to be set; skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type Principal, SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { AccountChoiceRequiredError, ForbiddenError } from "./errors.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { SystemCronService } from "./system-cron-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const A = "acct-ar-a";
const B = "acct-ar-b";
const REPO = "org/a";

const agent: Principal = { agentId: "ag", repos: [REPO], accountId: A };
const noAccessAgent: Principal = {
  agentId: "ag",
  repos: [REPO],
  accountId: "",
};
/** An admin whose ?accountId= narrowed it to B (principalFromContext). */
const adminQueryB: Principal = { ...SYSTEM_PRINCIPAL, accountId: B };

async function expectAccountRequired(p: Promise<unknown>): Promise<void> {
  const err = (await p.catch((e) => e)) as AccountChoiceRequiredError;
  expect(err).toBeInstanceOf(AccountChoiceRequiredError);
  expect(err.statusCode).toBe(422);
  expect(err.details.reason).toBe("account_required");
}

describeOrSkip("PullRequestService account resolution (integration)", () => {
  let prisma: PrismaClient;
  let service: PullRequestService;
  let n = 0;

  const claim = (p: Principal, override?: string) =>
    service.claim(
      p,
      { repo: REPO, prNumber: ++n, commitSha: "sha", claimedBy: "ag" },
      override,
    );
  const census = (p: Principal, override?: string) =>
    service.census(p, [{ repo: REPO, prNumber: ++n }], override);

  const writers: Record<string, (p: Principal, o?: string) => Promise<string>> =
    {
      claim: async (p, o) => (await claim(p, o)).record.accountId,
      census: async (p, o) => (await census(p, o))[0]?.accountId as string,
    };

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new PullRequestService(prisma);
    n = 0;
    await prisma.pullRequestEvent.deleteMany();
    await prisma.prFinding.deleteMany();
    await prisma.pullRequest.deleteMany();
  });

  afterEach(async () => {
    await prisma.pullRequestEvent.deleteMany();
    await prisma.pullRequest.deleteMany();
    await prisma.$disconnect();
  });

  for (const [name, write] of Object.entries(writers)) {
    describe(name, () => {
      it("agent stamps its own account, ignoring a client override", async () => {
        expect(await write(agent, B)).toBe(A);
      });

      it("agent without an account is a 403", async () => {
        await expect(write(noAccessAgent)).rejects.toBeInstanceOf(
          ForbiddenError,
        );
      });

      it("admin override wins over the principal's ?accountId=", async () => {
        expect(await write(adminQueryB, A)).toBe(A);
      });

      it("admin falls back to the principal's ?accountId=", async () => {
        expect(await write(adminQueryB)).toBe(B);
      });

      it("admin with no account is a 422 account_required", async () => {
        await expectAccountRequired(write(SYSTEM_PRINCIPAL));
        expect(await prisma.pullRequest.count()).toBe(0);
      });
    });
  }

  describe("getCensusCursor", () => {
    const seed = async (accountId: string, mergedAt: string) =>
      prisma.pullRequest.create({
        data: {
          accountId,
          repo: REPO,
          prNumber: ++n,
          origin: "human",
          mergedAt,
        },
      });

    it("reads the agent's own account, ignoring an override", async () => {
      await seed(A, "2026-01-01T00:00:00.000Z");
      await seed(B, "2026-02-01T00:00:00.000Z");
      expect(await service.getCensusCursor(agent, REPO, B)).toBe(
        "2026-01-01T00:00:00.000Z",
      );
    });

    it("admin override wins over ?accountId=, which wins over none", async () => {
      await seed(A, "2026-01-01T00:00:00.000Z");
      await seed(B, "2026-02-01T00:00:00.000Z");
      expect(await service.getCensusCursor(adminQueryB, REPO, A)).toBe(
        "2026-01-01T00:00:00.000Z",
      );
      expect(await service.getCensusCursor(adminQueryB, REPO)).toBe(
        "2026-02-01T00:00:00.000Z",
      );
    });

    it("no-access agent is a 403 and an admin with no account a 422", async () => {
      await expect(
        service.getCensusCursor(noAccessAgent, REPO),
      ).rejects.toBeInstanceOf(ForbiddenError);
      await expectAccountRequired(
        service.getCensusCursor(SYSTEM_PRINCIPAL, REPO),
      );
    });
  });
});

describeOrSkip("SystemCronService account resolution (integration)", () => {
  let prisma: PrismaClient;
  let service: SystemCronService;

  const def = (id: string) => ({
    id,
    name: "Audit",
    schedule: "0 9 * * *",
    titleTemplate: "Audit {repo}",
    descriptionTemplate: "Audit {repo}",
  });
  const adminA: Principal = { ...SYSTEM_PRINCIPAL, accountId: A };

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SystemCronService(prisma);
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
  });

  afterEach(async () => {
    await prisma.systemCronTrigger.deleteMany();
    await prisma.systemCronDefinition.deleteMany();
    await prisma.$disconnect();
  });

  it("create: admin ?accountId= stamps it; an explicit override wins", async () => {
    expect((await service.create(adminQueryB, def("ar-one"))).accountId).toBe(
      B,
    );
    expect(
      (await service.create(adminQueryB, def("ar-two"), A)).accountId,
    ).toBe(A);
  });

  it("create: admin with no account is a 422 account_required, nothing written", async () => {
    await expectAccountRequired(service.create(SYSTEM_PRINCIPAL, def("ar-x")));
    expect(await prisma.systemCronDefinition.count()).toBe(0);
  });

  it("agent writes stay admin-only (403) before any account is resolved", async () => {
    await expect(service.create(agent, def("ar-a"))).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it("per-cron writes act on the principal's account, not another's", async () => {
    await service.create(adminA, def("ar-cron"));
    await service.create(adminQueryB, def("ar-cron"));
    await service.update(adminQueryB, "ar-cron", { name: "Renamed" });
    const rows = await prisma.systemCronDefinition.findMany({
      where: { id: "ar-cron" },
    });
    expect(rows.find((r) => r.accountId === A)?.name).toBe("Audit");
    expect(rows.find((r) => r.accountId === B)?.name).toBe("Renamed");

    expect(
      (await service.setEnabled(adminQueryB, "ar-cron", false)).enabled,
    ).toBe(false);
    // An explicit override re-targets the other account.
    expect(
      (await service.setEnabled(adminQueryB, "ar-cron", false, A)).accountId,
    ).toBe(A);
    await service.delete(adminQueryB, "ar-cron");
    expect(
      await prisma.systemCronDefinition.count({ where: { id: "ar-cron" } }),
    ).toBe(1);
  });

  it("per-cron writes, fire and trigger reads are a 422 for an admin with no account", async () => {
    await service.create(adminA, def("ar-cron"));
    await expectAccountRequired(
      service.update(SYSTEM_PRINCIPAL, "ar-cron", { name: "x" }),
    );
    await expectAccountRequired(
      service.setEnabled(SYSTEM_PRINCIPAL, "ar-cron", true),
    );
    await expectAccountRequired(service.delete(SYSTEM_PRINCIPAL, "ar-cron"));
    await expectAccountRequired(
      service.fire(SYSTEM_PRINCIPAL, "ar-cron", {
        scheduledFor: "2026-11-14T09:00:00Z",
        repos: [],
      }),
    );
    await expectAccountRequired(
      service.lastTrigger(SYSTEM_PRINCIPAL, "ar-cron"),
    );
    await expectAccountRequired(
      service.recentTriggers(SYSTEM_PRINCIPAL, "ar-cron", 5),
    );
  });

  it("trigger reads: agent is pinned to its account, no-access agent is a 403", async () => {
    await service.create(adminA, def("ar-cron"));
    expect(await service.lastTrigger(agent, "ar-cron", B)).toEqual({
      scheduledFor: null,
    });
    await expect(
      service.lastTrigger(noAccessAgent, "ar-cron"),
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      service.recentTriggers(noAccessAgent, "ar-cron", 5),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("list: agent pinned, admin narrowed or overridden, else every account", async () => {
    await service.create(adminA, def("ar-in-a"));
    await service.create(adminQueryB, def("ar-in-b"));
    const customIds = async (p: Principal, accountId?: string | null) =>
      (await service.list(p, { accountId }))
        .filter((d) => !d.builtIn)
        .map((d) => `${d.accountId}:${d.id}`);

    // An agent without repo scope sees nothing narrowed in, so grant the repo
    // each cron's selected scope would need: `all` scope crons are visible.
    const scoped = { ...agent, repos: ["org/a"] };
    expect(await customIds(scoped, B)).toEqual([`${A}:ar-in-a`]);
    expect(await customIds(adminQueryB)).toEqual([`${B}:ar-in-b`]);
    expect(await customIds(adminQueryB, A)).toEqual([`${B}:ar-in-b`]);
    expect(await customIds(SYSTEM_PRINCIPAL, A)).toEqual([`${A}:ar-in-a`]);
    expect((await customIds(SYSTEM_PRINCIPAL)).sort()).toEqual([
      `${A}:ar-in-a`,
      `${B}:ar-in-b`,
    ]);
    expect(await service.list(noAccessAgent, {})).toEqual([]);
  });
});

describeOrSkip("SessionService.list account scope (integration)", () => {
  let prisma: PrismaClient;
  let service: SessionService;

  beforeEach(async () => {
    prisma = createPrismaClient(TEST_DB as string);
    service = new SessionService(prisma);
    await prisma.taskEvent.deleteMany();
    await prisma.task.deleteMany();
    await prisma.planDocument.deleteMany();
    await prisma.session.deleteMany();
    await prisma.session.createMany({
      data: [
        { slug: "ar-sess", accountId: A },
        { slug: "ar-sess", accountId: B },
      ],
    });
  });

  afterEach(async () => {
    await prisma.session.deleteMany();
    await prisma.$disconnect();
  });

  const accounts = async (
    p: Principal,
    filters: { accountId?: string | null } = {},
  ) =>
    (await service.list({ state: "all", ...filters }, p)).sessions
      .map((s) => s.accountId)
      .sort();

  it("an agent is pinned to its account, ignoring a client accountId", async () => {
    expect(await accounts(agent, { accountId: B })).toEqual([A]);
  });

  it("a no-access agent sees nothing", async () => {
    expect(await accounts(noAccessAgent)).toEqual([]);
  });

  it("an admin sees every account unless narrowed", async () => {
    expect(await accounts(SYSTEM_PRINCIPAL)).toEqual([A, B]);
    expect(await accounts(adminQueryB)).toEqual([B]);
  });

  it("an unrestricted admin's explicit override narrows to that account", async () => {
    expect(await accounts(SYSTEM_PRINCIPAL, { accountId: A })).toEqual([A]);
    expect(await accounts(adminQueryB, { accountId: A })).toEqual([B]);
  });
});
