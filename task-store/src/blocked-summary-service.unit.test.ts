/**
 * task-store/src/blocked-summary-service.unit.test.ts
 *
 * BlockedSummaryService read shape, over doubles that record every call:
 *  - the blocked-PR walk asks for a narrow projection and no total count
 *  - the blocked-task read and the link / episode reads select only the
 *    columns the summary uses
 *  - totals and groupings cover every blocked item when `limit` is smaller
 */

import { describe, expect, test } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import {
  BLOCKED_SUMMARY_PR_COLUMNS,
  BLOCKED_SUMMARY_TASK_COLUMNS,
  BlockedSummaryService,
} from "./blocked-summary-service.ts";

type Any = Record<string, unknown>;

function setup(opts: { prs: Any[]; tasks: Any[]; pageSize?: number }) {
  const listCalls: Any[] = [];
  const blockedCalls: unknown[][] = [];
  const taskFinds: Any[] = [];
  const episodeFinds: Any[] = [];
  const pageSize = opts.pageSize ?? 500;
  const prisma = {
    task: {
      findMany: async (args: Any) => {
        taskFinds.push(args);
        return [];
      },
    },
    blockEpisode: {
      findMany: async (args: Any) => {
        episodeFinds.push(args);
        return [];
      },
    },
    session: { findMany: async () => [] },
  };
  const taskService = {
    listBlocked: async (...args: unknown[]) => {
      blockedCalls.push(args);
      return opts.tasks;
    },
    resolveOwner: async () => undefined,
  };
  const prService = {
    list: async (_p: unknown, filters: Any) => {
      listCalls.push(filters);
      const start = filters.cursor ? Number(filters.cursor) : 0;
      const end = start + Math.min(Number(filters.limit), pageSize);
      return {
        prs: opts.prs.slice(start, end),
        total: opts.prs.length,
        limit: Number(filters.limit),
        nextCursor: end < opts.prs.length ? String(end) : null,
      };
    },
  };
  const service = new BlockedSummaryService(
    prisma as never,
    taskService as never,
    prService as never,
    { prPageSize: pageSize },
  );
  return { service, listCalls, blockedCalls, taskFinds, episodeFinds };
}

const pr = (n: number, over: Any = {}) => ({
  id: `pr-${n}`,
  accountId: "a",
  repo: "org/r",
  prNumber: n,
  title: `pr ${n}`,
  blocked: true,
  blockedReason: "ci red",
  blockedReasonCode: "ci_failing",
  blockedAt: `2026-12-01T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
  ...over,
});
const task = (n: number) => ({
  id: `T-${n}`,
  accountId: "a",
  repo: "org/r",
  session: "s",
  status: "blocked",
  title: `t${n}`,
  pr: null,
  blockedReason: "r",
  blockedReasonCode: "needs_human",
  blockedAt: `2026-11-01T00:00:${String(n % 60).padStart(2, "0")}.000Z`,
  hitl: false,
});

describe("BlockedSummaryService read shape", () => {
  test("the blocked-PR walk selects only its columns and skips the count", async () => {
    const prs = Array.from({ length: 5 }, (_, i) => pr(i + 1));
    const { service, listCalls } = setup({ prs, tasks: [], pageSize: 2 });
    await service.summary(SYSTEM_PRINCIPAL, {});
    expect(listCalls.length).toBe(3); // 2 + 2 + 1
    for (const c of listCalls) {
      expect(c.blocked).toBe(true);
      expect(c.skipTotal).toBe(true);
      const fields = c.fields as { select: Record<string, true> };
      expect(Object.keys(fields.select).sort()).toEqual(
        [...BLOCKED_SUMMARY_PR_COLUMNS].sort(),
      );
    }
  });

  test("the PR projection has the columns the items are built from, and no heavy ones", () => {
    for (const col of [
      "id",
      "accountId",
      "repo",
      "prNumber",
      "title",
      "blocked",
      "blockedReason",
      "blockedReasonCode",
      "blockedAt",
      "createdAt",
      "state",
    ]) {
      expect(BLOCKED_SUMMARY_PR_COLUMNS as readonly string[]).toContain(col);
    }
    for (const col of ["findings", "events", "body", "description"]) {
      expect(BLOCKED_SUMMARY_PR_COLUMNS as readonly string[]).not.toContain(
        col,
      );
    }
  });

  test("the blocked-task read is narrowed to the summary's columns", async () => {
    const { service, blockedCalls } = setup({ prs: [], tasks: [task(1)] });
    await service.summary(SYSTEM_PRINCIPAL, {});
    const select = blockedCalls[0]?.[3] as Record<string, true>;
    expect(Object.keys(select).sort()).toEqual(
      [...BLOCKED_SUMMARY_TASK_COLUMNS].sort(),
    );
    for (const heavy of ["description", "acceptanceCriteria", "note"]) {
      expect(select[heavy]).toBeUndefined();
    }
  });

  test("the episode read selects only the columns it uses", async () => {
    const { service, episodeFinds } = setup({ prs: [pr(1)], tasks: [] });
    await service.summary(SYSTEM_PRINCIPAL, {});
    expect(episodeFinds[0]?.select).toEqual({
      id: true,
      subjectId: true,
      reasonCode: true,
      reasonText: true,
      startTime: true,
    });
  });

  test("totals and groupings cover every blocked item when limit is smaller", async () => {
    const prs = Array.from({ length: 7 }, (_, i) => pr(i + 1));
    const tasks = Array.from({ length: 4 }, (_, i) => task(i + 1));
    const { service } = setup({ prs, tasks, pageSize: 3 });
    const r = await service.summary(SYSTEM_PRINCIPAL, { limit: 2 });
    expect(r.items.length).toBe(2);
    expect(r.nextCursor).not.toBeNull();
    expect(r.totals).toMatchObject({ tasks: 4, prs: 7 });
    expect(r.byReasonCode.reduce((n, g) => n + g.count, 0)).toBe(11);
    expect(r.bySession.reduce((n, g) => n + g.count, 0)).toBe(11);
    expect(r.byRepo.reduce((n, g) => n + g.count, 0)).toBe(11);
  });
});
