/**
 * task-store/src/ready.priority.smoke.test.ts
 *
 * Smoke test: ready responses carry a normalized priority. Tasks are
 * normalized in GET /tasks?ready=true; PRs get the highest priority among
 * linked tasks (joined on repo + pr) in GET /prs?ready=true, `medium` when
 * none. Real PullRequestService over an in-memory Prisma double (no DB).
 */

import { describe, expect, it } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { PullRequestService } from "./pull-request-service.ts";

type Row = Record<string, unknown>;

function prRow(prNumber: number): Row {
  return {
    id: `pr-${prNumber}`,
    accountId: "default",
    repo: "org/repo",
    prNumber,
    claimedBy: null,
    createdAt: new Date(prNumber * 1000),
  };
}

function makeService(prs: Row[], tasks: Row[]): PullRequestService {
  const prisma = {
    pullRequest: { findMany: async () => prs, count: async () => prs.length },
    task: { findMany: async () => tasks },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal Prisma double
  return new PullRequestService(prisma as any);
}

const task = (pr: number | null, priority: string | null): Row => ({
  accountId: "default",
  repo: "org/repo",
  pr,
  priority,
});

describe("PullRequestService.list({ ready }) priority", () => {
  it("joins priority from linked tasks: linked, unlinked, multiple per PR", async () => {
    const svc = makeService(
      [prRow(1), prRow(2), prRow(3), prRow(4)],
      [
        task(1, "high"),
        task(3, "low"),
        task(3, "urgent"), // legacy value normalizes to high
        task(4, "weird"), // unknown normalizes to medium
        task(null, "high"),
      ],
    );
    const { prs } = await svc.list(SYSTEM_PRINCIPAL, { ready: true });
    const byNumber = Object.fromEntries(
      prs.map((p) => [p.prNumber, (p as unknown as Row).priority]),
    );
    expect(byNumber).toEqual({
      1: "high",
      2: "medium",
      3: "high",
      4: "medium",
    });
  });

  it("does not add priority when ready is not requested", async () => {
    const svc = makeService([prRow(1)], [task(1, "high")]);
    const { prs } = await svc.list(SYSTEM_PRINCIPAL, {});
    expect("priority" in prs[0]).toBe(false);
  });
});
