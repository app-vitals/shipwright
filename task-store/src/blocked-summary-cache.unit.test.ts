/**
 * task-store/src/blocked-summary-cache.unit.test.ts
 *
 * CachedBlockedSummaryService: identical concurrent summaries share one
 * computation; the cache never crosses accounts, agents, repo scopes or
 * filters; failures are not cached.
 */

import { describe, expect, test } from "bun:test";
import type { Principal } from "./access-policy.ts";
import {
  blockedSummaryCacheKey,
  CachedBlockedSummaryService,
} from "./blocked-summary-cache.ts";
import type {
  BlockedSummaryFilter,
  BlockedSummaryResult,
  BlockedSummaryServiceLike,
} from "./blocked-summary-service.ts";

const result = (tag: string): BlockedSummaryResult => ({
  totals: { tasks: 0, prs: 0, waiting: 0, mergedStillFlagged: 0 },
  waiting: { byState: [], bySession: [], byRepo: [] },
  byReasonCode: [],
  bySession: [],
  byRepo: [],
  items: [],
  limit: 100,
  nextCursor: tag,
});

function makeInner() {
  const calls: { principal: Principal; filter: BlockedSummaryFilter }[] = [];
  let gate: Promise<void> = Promise.resolve();
  let fail = false;
  const inner: BlockedSummaryServiceLike = {
    async summary(principal, filter) {
      calls.push({ principal, filter });
      await gate;
      if (fail) throw new Error("db down");
      return result(`call-${calls.length}`);
    },
  };
  return {
    inner,
    calls,
    hold(p: Promise<void>) {
      gate = p;
    },
    failNext(v: boolean) {
      fail = v;
    },
  };
}

const p = (over: Partial<Principal> = {}): Principal => ({
  agentId: "agent-1",
  repos: ["org/a", "org/b"],
  accountId: "acct-1",
  ...over,
});

describe("CachedBlockedSummaryService", () => {
  test("N identical concurrent requests do one computation", async () => {
    const m = makeInner();
    let release!: () => void;
    m.hold(new Promise<void>((r) => (release = r)));
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    const calls = Array.from({ length: 8 }, () =>
      svc.summary(p(), { repo: ["org/a"], limit: 10 }),
    );
    release();
    const out = await Promise.all(calls);
    expect(m.calls.length).toBe(1);
    expect(new Set(out.map((r) => r.nextCursor)).size).toBe(1);
  });

  test("a result is reused within the TTL", async () => {
    const m = makeInner();
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    await svc.summary(p(), {});
    await svc.summary(p(), {});
    expect(m.calls.length).toBe(1);
  });

  test("a different account, agent or repo scope never shares a result", async () => {
    const m = makeInner();
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    await svc.summary(p(), {});
    await svc.summary(p({ accountId: "acct-2" }), {});
    await svc.summary(p({ accountId: null }), {});
    await svc.summary(p({ agentId: "agent-2" }), {});
    await svc.summary(p({ agentId: null }), {});
    await svc.summary(p({ repos: ["org/a"] }), {});
    await svc.summary(p({ repos: null }), {});
    await svc.summary(p({ repos: [] }), {});
    expect(m.calls.length).toBe(8);
  });

  test("every filter field is part of the key", async () => {
    const m = makeInner();
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    const filters: BlockedSummaryFilter[] = [
      {},
      { repo: "org/a" },
      { repo: ["org/a", "org/b"] },
      { session: "s1" },
      { owner: "a@example.com" },
      { ownerId: "u1" },
      { limit: 5 },
      { cursor: "abc" },
    ];
    for (const f of filters) await svc.summary(p(), f);
    expect(m.calls.length).toBe(filters.length);
  });

  test("equivalent requests share: repo order, a string vs one-element list, default limit", async () => {
    const m = makeInner();
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    await svc.summary(p({ repos: ["org/b", "org/a"] }), {
      repo: ["org/b", "org/a"],
    });
    await svc.summary(p({ repos: ["org/a", "org/b"] }), {
      repo: ["org/a", "org/b"],
      limit: 100,
    });
    await svc.summary(p(), { repo: "org/a" });
    await svc.summary(p(), { repo: ["org/a"] });
    expect(m.calls.length).toBe(2);
  });

  test("the key is injective across field boundaries", () => {
    const a = blockedSummaryCacheKey(p(), { session: "x", owner: "y" });
    const b = blockedSummaryCacheKey(p(), { session: "x\u0000y" });
    const c = blockedSummaryCacheKey(p(), { owner: "x", session: "y" });
    expect(new Set([a, b, c]).size).toBe(3);
  });

  test("failures are not cached", async () => {
    const m = makeInner();
    const svc = new CachedBlockedSummaryService(m.inner, { ttlMs: 15_000 });
    m.failNext(true);
    await expect(svc.summary(p(), {})).rejects.toThrow("db down");
    m.failNext(false);
    const ok = await svc.summary(p(), {});
    expect(ok.nextCursor).toBe("call-2");
    expect(m.calls.length).toBe(2);
  });
});
