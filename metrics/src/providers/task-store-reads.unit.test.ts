/**
 * metrics/src/providers/task-store-reads.unit.test.ts
 * Unit: cache-key derivation and strict-subset derivation for the provider's
 * task-store reads. Pure logic, no I/O.
 */

import { describe, expect, test } from "bun:test";
import type { PrRecord, TaskRecord } from "../lib/task-store-client.ts";
import {
  ACCOUNT_SCOPE,
  accountScope,
  deriveSubset,
  isSupersetRead,
  readKey,
  type WindowedRead,
  windowedReadKey,
} from "./task-store-reads.ts";

const WIN = {
  from: "2026-06-04T07:00:00.000Z",
  to: "2026-06-11T06:59:59.999Z",
};

const prRead = (
  over: Partial<WindowedRead> = {},
  filter: WindowedRead["filter"] = {},
): WindowedRead => ({
  resource: "prs",
  window: WIN,
  repo: null,
  filter,
  ...over,
});

describe("readKey", () => {
  test("is independent of property order and drops undefined fields", () => {
    expect(readKey({ kind: "x", a: 1, b: "two", c: undefined })).toBe(
      readKey({ b: "two", kind: "x", a: 1 }),
    );
  });

  test("differs by query shape, window and scope", () => {
    const base = { kind: "coverageHistory", scope: null, since: WIN.from };
    const keys = new Set([
      readKey(base),
      readKey({ ...base, kind: "coverageLatest" }),
      readKey({ ...base, since: "2026-05-01T00:00:00.000Z" }),
      readKey({ ...base, scope: "org/alpha" }),
      readKey({ ...base, scope: ACCOUNT_SCOPE }),
      readKey({ ...base, limit: 2 }),
    ]);
    expect(keys.size).toBe(6);
  });
});

describe("windowedReadKey", () => {
  test("covers resource, window, repo scope and filter", () => {
    const keys = new Set([
      windowedReadKey(prRead()),
      windowedReadKey(prRead({ resource: "tasks" })),
      windowedReadKey(
        prRead({ window: { from: "2026-05-12T07:00:00.000Z", to: WIN.to } }),
      ),
      windowedReadKey(
        prRead({ window: { from: WIN.from, to: "2026-06-10T00:00:00.000Z" } }),
      ),
      windowedReadKey(prRead({ repo: "org/alpha" })),
      windowedReadKey(prRead({}, { state: "merged" })),
      windowedReadKey(prRead({}, { reviewState: "approved" })),
    ]);
    expect(keys.size).toBe(7);
  });

  test("an unscoped read never shares a key with a repo-scoped one", () => {
    expect(windowedReadKey(prRead())).not.toBe(
      windowedReadKey(prRead({ repo: "org/alpha" })),
    );
  });

  test("filter field order does not matter", () => {
    expect(
      windowedReadKey(prRead({}, { state: "merged", reviewState: "approved" })),
    ).toBe(
      windowedReadKey(prRead({}, { reviewState: "approved", state: "merged" })),
    );
  });
});

describe("account scope", () => {
  test("accountScope is ACCOUNT_SCOPE with no account and distinct per account", () => {
    expect(accountScope()).toBe(ACCOUNT_SCOPE);
    expect(accountScope(null)).toBe(ACCOUNT_SCOPE);
    expect(accountScope("acct-a")).not.toBe(ACCOUNT_SCOPE);
    expect(accountScope("acct-a")).not.toBe(accountScope("acct-b"));
  });

  test("windowedReadKey: no account behaves as today; accounts never share a key", () => {
    const legacy = windowedReadKey(prRead());
    expect(windowedReadKey(prRead({ account: null }))).toBe(legacy);
    expect(windowedReadKey(prRead({ account: "acct-a" }))).not.toBe(legacy);
    expect(windowedReadKey(prRead({ account: "acct-a" }))).not.toBe(
      windowedReadKey(prRead({ account: "acct-b" })),
    );
  });

  test("isSupersetRead is false across accounts, true within one", () => {
    const narrow = prRead({ account: "acct-a" }, { state: "merged" });
    expect(isSupersetRead(prRead({ account: null }), narrow)).toBe(false);
    expect(isSupersetRead(prRead({ account: "acct-b" }), narrow)).toBe(false);
    expect(isSupersetRead(prRead({ account: "acct-a" }), narrow)).toBe(true);
    expect(isSupersetRead(prRead(), prRead({}, { state: "merged" }))).toBe(
      true,
    );
  });
});

describe("isSupersetRead", () => {
  test("an unfiltered window read is a superset of a narrower filter on the same window and scope", () => {
    expect(isSupersetRead(prRead(), prRead({}, { state: "merged" }))).toBe(
      true,
    );
  });

  test("an identical read is a superset of itself", () => {
    expect(isSupersetRead(prRead(), prRead())).toBe(true);
  });

  test("a later window end still covers an earlier one with the same start", () => {
    const wider = prRead({
      window: { from: WIN.from, to: "2026-06-20T00:00:00.000Z" },
    });
    expect(isSupersetRead(wider, prRead({}, { state: "merged" }))).toBe(true);
  });

  test("rejects a different window start (server pre-filter differs)", () => {
    const earlier = prRead({
      window: { from: "2026-05-12T07:00:00.000Z", to: WIN.to },
    });
    expect(isSupersetRead(earlier, prRead({}, { state: "merged" }))).toBe(
      false,
    );
    expect(isSupersetRead(prRead(), earlier)).toBe(false);
  });

  test("rejects an earlier window end", () => {
    const shorter = prRead({
      window: { from: WIN.from, to: "2026-06-05T00:00:00.000Z" },
    });
    expect(isSupersetRead(shorter, prRead())).toBe(false);
  });

  test("rejects a different repo scope, in either direction", () => {
    expect(isSupersetRead(prRead(), prRead({ repo: "org/alpha" }))).toBe(false);
    expect(isSupersetRead(prRead({ repo: "org/alpha" }), prRead())).toBe(false);
  });

  test("rejects a different resource", () => {
    expect(isSupersetRead(prRead({ resource: "tasks" }), prRead())).toBe(false);
  });

  test("rejects a cached read whose server filter is narrower or different", () => {
    const merged = prRead({}, { state: "merged" });
    expect(isSupersetRead(merged, prRead())).toBe(false);
    expect(isSupersetRead(merged, prRead({}, { state: "open" }))).toBe(false);
    expect(
      isSupersetRead(merged, prRead({}, { state: "merged", reviewState: "x" })),
    ).toBe(true);
  });
});

describe("deriveSubset", () => {
  const pr = (
    id: string,
    state: PrRecord["state"],
    reviewState: PrRecord["reviewState"],
    createdAt: string,
    mergedAt: string | null = null,
  ): PrRecord => ({
    id,
    repo: "org/alpha",
    state,
    reviewState,
    createdAt,
    mergedAt,
  });

  const rows: PrRecord[] = [
    pr(
      "a",
      "merged",
      "approved",
      "2026-06-05T00:00:00.000Z",
      "2026-06-06T00:00:00.000Z",
    ),
    pr("b", "open", "pending", "2026-06-07T00:00:00.000Z"),
    pr(
      "c",
      "merged",
      "posted",
      "2026-06-08T00:00:00.000Z",
      "2026-06-09T00:00:00.000Z",
    ),
    pr("d", "closed", "approved", "2026-06-09T00:00:00.000Z"),
  ];

  test("applies the narrower server filter to cached rows", () => {
    const out = deriveSubset(rows, prRead({}, { state: "merged" }));
    expect(out.map((p) => p.id)).toEqual(["a", "c"]);
  });

  test("combines several filter fields", () => {
    const out = deriveSubset(
      rows,
      prRead({}, { state: "merged", reviewState: "approved" }),
    );
    expect(out.map((p) => p.id)).toEqual(["a"]);
  });

  test("re-applies the requested window end using the PR anchor", () => {
    const out = deriveSubset(
      rows,
      prRead({ window: { from: WIN.from, to: "2026-06-07T12:00:00.000Z" } }),
    );
    expect(out.map((p) => p.id)).toEqual(["a", "b"]);
  });

  test("uses the task anchor and status for task reads", () => {
    const tasks: TaskRecord[] = [
      { id: "T-1", status: "merged", completedAt: "2026-06-05T00:00:00.000Z" },
      { id: "T-2", status: "blocked", startedAt: "2026-06-06T00:00:00.000Z" },
      { id: "T-3", status: "merged", completedAt: "2026-06-10T00:00:00.000Z" },
    ];
    const out = deriveSubset(tasks, {
      resource: "tasks",
      window: { from: WIN.from, to: "2026-06-08T00:00:00.000Z" },
      repo: null,
      filter: { status: "merged" },
    });
    expect(out.map((t) => t.id)).toEqual(["T-1"]);
  });
});
