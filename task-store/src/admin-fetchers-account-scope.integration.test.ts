/**
 * task-store/src/admin-fetchers-account-scope.integration.test.ts
 *
 * SSP-6.8 — end-to-end isolation for the admin UI's task-store fetchers
 * (admin/src/coding/task-store-fetchers.ts): the real fetchers, holding the single
 * admin token, driven against the real task-store app and a real Postgres DB
 * for one two-account scenario. The fetchers' injected `fetch` routes each
 * request into `app.request()` in-process (no socket, no global override).
 *
 * Lives here rather than under admin/ because this package owns the
 * task-store app, its Prisma client and the test DB wiring; the fetcher
 * module is dependency-free, so the import pulls in nothing else. It goes
 * through the `@shipwright/admin` package specifier (a task-store
 * devDependency); the module it resolves to sits outside this package's
 * `rootDir`, so the file is type-checked by its own
 * tsconfig.cross-package.json and excluded from tsconfig.json.
 *
 * Requires DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST; the suite skips otherwise.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  ALL_ACCOUNTS,
  accountScope,
} from "@shipwright/admin/coding/account-scope";
import { createTaskStoreFetchers } from "@shipwright/admin/coding/task-store-fetchers";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { AdherenceFactReadService } from "./adherence-fact-read-service.ts";
import { createTaskStoreApp } from "./app.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { GateEventReadService } from "./gate-event-read-service.ts";
import { createPrismaClient, type PrismaClient } from "./prisma-client.ts";
import { PullRequestService } from "./pull-request-service.ts";
import { SessionService } from "./session-service.ts";
import { TaskService } from "./task-service.ts";
import { TaskTokenService } from "./token-service.ts";
import { VerificationCheckService } from "./verification-check-service.ts";

const TEST_DB = process.env.DATABASE_URL_SHIPWRIGHT_TASK_STORE_TEST;
const describeOrSkip = TEST_DB ? describe : describe.skip;

const ACCT_A = "acct-a";
const ACCT_B = "acct-b";
// Both accounts reuse the same repo and session slug: only accountId differs.
const REPO = "org/shared";
const SLUG = "shared-session";

describeOrSkip(
  "admin task-store fetchers — account isolation (integration)",
  () => {
    let prisma: PrismaClient;
    let fetchers: ReturnType<typeof createTaskStoreFetchers>;

    beforeEach(async () => {
      prisma = createPrismaClient(TEST_DB as string);
      await prisma.verificationCheck.deleteMany();
      await prisma.pullRequestEvent.deleteMany();
      await prisma.prFinding.deleteMany();
      await prisma.pullRequest.deleteMany();
      await prisma.taskToken.deleteMany();
      await prisma.taskEvent.deleteMany();
      await prisma.task.deleteMany();
      await prisma.session.deleteMany();

      const tokenService = new TaskTokenService(prisma);
      const adminToken = (await tokenService.create(SYSTEM_PRINCIPAL, "admin"))
        .rawToken;
      const sessionService = new SessionService(prisma);
      const app = createTaskStoreApp({
        taskService: new TaskService(prisma),
        tokenService,
        sessionService,
        pullRequestService: new PullRequestService(prisma),
        verificationCheckService: new VerificationCheckService(prisma),
        gateEventReadService: new GateEventReadService(prisma),
        adherenceFactReadService: new AdherenceFactReadService(prisma),
      });
      fetchers = createTaskStoreFetchers({
        url: "http://task-store.test",
        adminToken,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          return app.request(`${url.pathname}${url.search}`, init);
        },
      });

      for (const [id, accountId] of [
        ["A-1", ACCT_A],
        ["B-1", ACCT_B],
        ["D-1", DEFAULT_ACCOUNT_ID],
      ] as const) {
        await prisma.task.create({
          data: {
            id,
            title: id,
            status: "pending",
            repo: REPO,
            session: SLUG,
            accountId,
          },
        });
        await prisma.session.create({ data: { slug: SLUG, accountId } });
      }
      await prisma.pullRequest.create({
        data: { repo: REPO, prNumber: 1, accountId: ACCT_A },
      });
      await prisma.pullRequest.create({
        data: { repo: REPO, prNumber: 1, accountId: ACCT_B },
      });
    });

    afterEach(async () => {
      // Leftover VerificationCheck rows would block other integration
      // files' task deleteMany() via VerificationCheck_taskId_fkey.
      await prisma.verificationCheck.deleteMany();
      await prisma.$disconnect();
    });

    it("lists only the requested account's tasks; no accountId lists every account", async () => {
      const a = await fetchers.fetchTaskStoreTasks<{ tasks: { id: string }[] }>(
        new URLSearchParams(),
        accountScope(ACCT_A),
      );
      expect(a.tasks.map((t) => t.id)).toEqual(["A-1"]);

      const all = await fetchers.fetchTaskStoreTasks<{
        tasks: { id: string }[];
      }>(new URLSearchParams(), ALL_ACCOUNTS);
      expect(all.tasks.map((t) => t.id).sort()).toEqual(["A-1", "B-1", "D-1"]);
    });

    it("another account's task id reads and releases as not found", async () => {
      expect(
        await fetchers.fetchTaskStoreTask("B-1", accountScope(ACCT_A)),
      ).toBeNull();
      expect(
        await fetchers.fetchTaskStoreTask<{ id: string }>(
          "A-1",
          accountScope(ACCT_A),
        ),
      ).toMatchObject({ id: "A-1" });
      await expect(
        fetchers.releaseTask("B-1", accountScope(ACCT_A)),
      ).rejects.toThrow("404");
    });

    it("scopes PR lists and by-id reads to the account", async () => {
      const a = await fetchers.fetchTaskStorePrs<{
        prs: { id: string; accountId: string }[];
      }>(
        new URLSearchParams({ repo: REPO, prNumber: "1" }),
        accountScope(ACCT_A),
      );
      expect(a.prs.map((p) => p.accountId)).toEqual([ACCT_A]);

      const b = await fetchers.fetchTaskStorePrs<{ prs: { id: string }[] }>(
        new URLSearchParams(),
        accountScope(ACCT_B),
      );
      const bId = b.prs[0]?.id as string;
      expect(
        await fetchers.fetchTaskStorePrById(bId, accountScope(ACCT_A)),
      ).toBeNull();
      expect(
        await fetchers.fetchTaskStorePrById<{ id: string }>(
          bId,
          accountScope(ACCT_B),
        ),
      ).toMatchObject({ id: bId });
    });

    it("scopes sessions, and a session patch never crosses accounts", async () => {
      const a = await fetchers.fetchTaskStoreSessions<{
        sessions: { accountId: string }[];
      }>(new URLSearchParams({ state: "all" }), accountScope(ACCT_A));
      expect(a.sessions.map((s) => s.accountId)).toEqual([ACCT_A]);

      const all = await fetchers.fetchTaskStoreSessions<{
        sessions: { accountId: string }[];
      }>(new URLSearchParams({ state: "all" }), ALL_ACCOUNTS);
      expect(all.sessions.map((s) => s.accountId).sort()).toEqual(
        [ACCT_A, ACCT_B, DEFAULT_ACCOUNT_ID].sort(),
      );

      // homeRepo is a persisted, directly observable column (cast past the
      // narrowed owner-only fetcher type).
      await fetchers.patchTaskStoreSession(
        SLUG,
        { homeRepo: "org/a-home" } as { owner?: string },
        accountScope(ACCT_A),
      );
      const rows = await prisma.session.findMany({
        orderBy: { accountId: "asc" },
      });
      expect(
        Object.fromEntries(rows.map((r) => [r.accountId, r.homeRepo ?? null])),
      ).toEqual({
        [ACCT_A]: "org/a-home",
        [ACCT_B]: null,
        [DEFAULT_ACCOUNT_ID]: null,
      });
    });

    it("distinct values are scoped to the account", async () => {
      await prisma.task.create({
        data: {
          id: "B-2",
          title: "B-2",
          status: "pending",
          repo: "org/b-only",
          accountId: ACCT_B,
        },
      });
      expect(
        (await fetchers.fetchDistinctTaskValues(accountScope(ACCT_A))).repos,
      ).toEqual([REPO]);
      expect(
        (
          await fetchers.fetchDistinctTaskValues(accountScope(ACCT_B))
        ).repos.sort(),
      ).toEqual(["org/b-only", REPO].sort());
    });

    it("bulk adherence facts carry only the requested account's tasks, PRs and checks", async () => {
      for (const [taskId, accountId] of [
        ["A-1", ACCT_A],
        ["B-1", ACCT_B],
      ] as const) {
        await prisma.verificationCheck.create({
          data: {
            taskId,
            accountId,
            repo: REPO,
            checkName: "unit",
            status: "ran_passed",
            at: "2026-01-05T00:00:00.000Z",
          },
        });
      }
      // Recorded before the window: still joined to its in-window task.
      await prisma.verificationCheck.create({
        data: {
          taskId: "A-1",
          accountId: ACCT_A,
          repo: REPO,
          checkName: "lint",
          status: "ran_passed",
          at: "2025-12-01T00:00:00.000Z",
        },
      });

      // Gate events of both accounts' PRs (same repo and number).
      for (const accountId of [ACCT_A, ACCT_B]) {
        const pr = await prisma.pullRequest.findFirstOrThrow({
          where: { accountId, repo: REPO, prNumber: 1 },
        });
        await prisma.pullRequestEvent.create({
          data: {
            prRecordId: pr.id,
            field: "gate",
            method: "recordGate",
            newValue: JSON.stringify({ outcome: "pass", runId: accountId }),
            at: "2026-01-05T00:00:00.000Z",
          },
        });
        await prisma.pullRequestEvent.create({
          data: {
            prRecordId: pr.id,
            field: "reviewState",
            method: "patch",
            newValue: "approved",
            at: "2026-01-05T00:00:00.000Z",
          },
        });
      }

      const since = "2026-01-01T00:00:00.000Z";
      const a = await fetchers.getAdherenceFacts(
        { since },
        accountScope(ACCT_A),
      );
      expect(
        a.gateEvents.map((e) => [
          e.repo,
          e.prNumber,
          JSON.parse(e.newValue ?? "{}").runId,
        ]),
      ).toEqual([[REPO, 1, ACCT_A]]);
      expect(a.tasks.map((t) => t.id)).toEqual(["A-1"]);
      expect(a.prs.map((p) => p.accountId)).toEqual([ACCT_A]);
      expect(a.checks.map((c) => [c.taskId, c.checkName])).toEqual([
        ["A-1", "lint"],
        ["A-1", "unit"],
      ]);

      const all = await fetchers.getAdherenceFacts({ since }, ALL_ACCOUNTS);
      expect(all.tasks.map((t) => t.id).sort()).toEqual(["A-1", "B-1", "D-1"]);
      expect(all.checks.map((c) => c.taskId).sort()).toEqual([
        "A-1",
        "A-1",
        "B-1",
      ]);
      expect(all.gateEvents).toHaveLength(2);
    });
  },
);
