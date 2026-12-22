/**
 * task-store/src/pull-request-service.skip-total.unit.test.ts
 *
 * PullRequestService.list for the blocked-summary walk, asserted on the
 * Prisma calls: a `blocked` read never issues a count query, `skipTotal`
 * drops the per-page count on a plain read, and a field projection pushes
 * down as the `select` (no findings/events include).
 */

import { describe, expect, test } from "bun:test";
import { SYSTEM_PRINCIPAL } from "./access-policy.ts";
import { PullRequestService } from "./pull-request-service.ts";

type Any = Record<string, unknown>;

function makeDouble(rows: Any[]) {
  const calls: { op: string; args?: Any }[] = [];
  const prisma = {
    pullRequest: {
      findMany: (args: Any) => {
        calls.push({ op: "pullRequest.findMany", args });
        return Promise.resolve(rows);
      },
      count: (args: Any) => {
        calls.push({ op: "pullRequest.count", args });
        return Promise.resolve(rows.length);
      },
    },
    task: {
      findMany: (args: Any) => {
        calls.push({ op: "task.findMany", args });
        return Promise.resolve([]);
      },
    },
    $transaction: (ops: Promise<unknown>[]) => {
      calls.push({ op: "$transaction" });
      return Promise.all(ops);
    },
  };
  return { prisma, calls };
}

const fields = {
  requested: ["repo"],
  select: { id: true, createdAt: true, repo: true },
  derived: new Set<string>(),
  output: ["id", "repo"],
} as never;

const row = (n: number) => ({
  id: `pr-${n}`,
  createdAt: new Date(2026, 0, n),
  accountId: "a",
  repo: "org/r",
  prNumber: n,
  blocked: true,
});

describe("PullRequestService.list count and projection", () => {
  test("a blocked read issues no count query and uses the projection", async () => {
    const { prisma, calls } = makeDouble([row(1), row(2), row(3)]);
    const svc = new PullRequestService(prisma as never);
    const r = await svc.list(SYSTEM_PRINCIPAL, {
      blocked: true,
      limit: 2,
      fields,
      skipTotal: true,
    });
    expect(r.prs.length).toBe(2);
    expect(r.total).toBe(3);
    expect(r.nextCursor).not.toBeNull();
    expect(calls.map((c) => c.op)).not.toContain("pullRequest.count");
    expect(calls.map((c) => c.op)).not.toContain("$transaction");
    const read = calls.find((c) => c.op === "pullRequest.findMany");
    const sel = read?.args?.select as Record<string, true>;
    expect(sel).toBeDefined();
    expect(read?.args?.include).toBeUndefined();
    expect(Object.keys(sel).sort()).toEqual(
      ["accountId", "blocked", "createdAt", "id", "prNumber", "repo"].sort(),
    );
  });

  test("skipTotal drops the count (and the transaction) on a plain page", async () => {
    const { prisma, calls } = makeDouble([row(1), row(2)]);
    const svc = new PullRequestService(prisma as never);
    const r = await svc.list(SYSTEM_PRINCIPAL, {
      limit: 5,
      fields,
      skipTotal: true,
    });
    expect(r.prs.length).toBe(2);
    expect(calls.map((c) => c.op)).toEqual(["pullRequest.findMany"]);
  });

  test("without skipTotal a plain page still counts", async () => {
    const { prisma, calls } = makeDouble([row(1)]);
    const svc = new PullRequestService(prisma as never);
    const r = await svc.list(SYSTEM_PRINCIPAL, { limit: 5, fields });
    expect(r.total).toBe(1);
    expect(calls.map((c) => c.op)).toContain("pullRequest.count");
  });
});
