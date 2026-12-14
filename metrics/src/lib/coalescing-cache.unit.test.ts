/**
 * metrics/src/lib/coalescing-cache.unit.test.ts
 * Unit tests for CoalescingCache — single-flight + short-TTL cache.
 */

import { describe, expect, test } from "bun:test";
import { CoalescingCache } from "./coalescing-cache.ts";
import { FixedClock } from "./test-helpers.ts";

describe("CoalescingCache", () => {
  test("two concurrent get() calls with the same key and a slow fn share exactly one underlying call", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock);
    let callCount = 0;
    let resolveFn: (v: string) => void = () => {};
    const fn = () =>
      new Promise<string>((resolve) => {
        callCount++;
        resolveFn = resolve;
      });

    const p1 = cache.get("key-a", fn);
    const p2 = cache.get("key-a", fn);

    expect(callCount).toBe(1);

    resolveFn("value");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("value");
    expect(r2).toBe("value");
    expect(callCount).toBe(1);
  });

  test("an in-flight call that outlives the TTL is NOT evicted mid-flight (no duplicate fn invocation while pending)", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 5000);
    let callCount = 0;
    let resolveFn: (v: string) => void = () => {};
    const fn = () =>
      new Promise<string>((resolve) => {
        callCount++;
        resolveFn = resolve;
      });

    const p1 = cache.get("key-a", fn);

    // Advance the fake clock well past the TTL while the call is still pending.
    clock.advance(30_000);

    // A second concurrent get() call while still pending must still share the
    // same in-flight promise, not re-invoke fn — the eviction timer only
    // starts at resolution, never at call time.
    const p2 = cache.get("key-a", fn);
    expect(callCount).toBe(1);

    resolveFn("value");
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe("value");
    expect(r2).toBe("value");
    expect(callCount).toBe(1);
  });

  test("a rejected fn() is not cached — the next get() call re-invokes fn", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock);
    let callCount = 0;
    const fn = () => {
      callCount++;
      return Promise.reject(new Error("boom"));
    };

    await expect(cache.get("key-a", fn)).rejects.toThrow("boom");
    expect(callCount).toBe(1);

    // Next call re-invokes fn from scratch (not poisoned by the rejection).
    const fn2 = () => {
      callCount++;
      return Promise.resolve("recovered");
    };
    const result = await cache.get("key-a", fn2);
    expect(result).toBe("recovered");
    expect(callCount).toBe(2);
  });

  test("after the cached value resolves, advancing the fake clock past the TTL causes the next get() to invoke fn again", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 5000);
    let callCount = 0;
    const fn = () => {
      callCount++;
      return Promise.resolve(`value-${callCount}`);
    };

    const first = await cache.get("key-a", fn);
    expect(first).toBe("value-1");
    expect(callCount).toBe(1);

    // Still within TTL — should reuse cached value, no re-invocation.
    clock.advance(4000);
    const second = await cache.get("key-a", fn);
    expect(second).toBe("value-1");
    expect(callCount).toBe(1);

    // Advance past the TTL (measured from resolution time) — next call must
    // invoke fn again.
    clock.advance(2000);
    const third = await cache.get("key-a", fn);
    expect(third).toBe("value-2");
    expect(callCount).toBe(2);
  });

  test("different keys do not interfere with each other", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock);
    let callCountA = 0;
    let callCountB = 0;
    const fnA = () => {
      callCountA++;
      return Promise.resolve("a");
    };
    const fnB = () => {
      callCountB++;
      return Promise.resolve("b");
    };

    const [a, b] = await Promise.all([
      cache.get("key-a", fnA),
      cache.get("key-b", fnB),
    ]);
    expect(a).toBe("a");
    expect(b).toBe("b");
    expect(callCountA).toBe(1);
    expect(callCountB).toBe(1);
  });

  test("reuses within TTL and refetches after (injected clock)", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 1000);
    let n = 0;
    const fn = () => Promise.resolve(++n);
    expect(await cache.get("k", fn)).toBe(1);
    clock.advance(999);
    expect(await cache.get("k", fn)).toBe(1);
    clock.advance(2);
    expect(await cache.get("k", fn)).toBe(2);
  });

  test("never holds more than MAX_ENTRIES (256) entries", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 60_000);
    for (let i = 0; i < CoalescingCache.MAX_ENTRIES + 24; i++) {
      await cache.get(`k${i}`, () => Promise.resolve(i));
      expect(cache.size).toBeLessThanOrEqual(CoalescingCache.MAX_ENTRIES);
    }
    expect(CoalescingCache.MAX_ENTRIES).toBe(256);
    expect(cache.size).toBe(256);
  });

  test("evicts the least-recently-used settled entry when full", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 60_000);
    const calls: Record<string, number> = {};
    const mk = (k: string) => () => {
      calls[k] = (calls[k] ?? 0) + 1;
      return Promise.resolve(k);
    };
    for (let i = 0; i < CoalescingCache.MAX_ENTRIES; i++) {
      await cache.get(`k${i}`, mk(`k${i}`));
    }
    // Touch k0 so k1 becomes the LRU.
    await cache.get("k0", mk("k0"));
    await cache.get("new", mk("new"));
    await cache.get("k0", mk("k0"));
    expect(calls.k0).toBe(1); // retained
    await cache.get("k1", mk("k1"));
    expect(calls.k1).toBe(2); // evicted
  });

  test("N accounts x the read shapes do not evict in-flight entries", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 60_000);
    const accounts = 20;
    const shapes = 8;
    const resolvers: Array<(v: number) => void> = [];
    let calls = 0;
    const pending: Promise<number>[] = [];
    for (let a = 0; a < accounts; a++) {
      for (let s = 0; s < shapes; s++) {
        pending.push(
          cache.get(`acct${a}:shape${s}`, () => {
            calls++;
            return new Promise<number>((r) => resolvers.push(r));
          }),
        );
      }
    }
    expect(accounts * shapes).toBeLessThan(CoalescingCache.MAX_ENTRIES);
    expect(cache.size).toBe(accounts * shapes);
    // Every key is still tracked: a repeat call shares the in-flight promise.
    for (let a = 0; a < accounts; a++) {
      for (let s = 0; s < shapes; s++) {
        const again = cache.get(`acct${a}:shape${s}`, () => {
          calls++;
          return Promise.resolve(-1);
        });
        expect(again).toBe(pending[a * shapes + s]);
      }
    }
    expect(calls).toBe(accounts * shapes);
    for (const r of resolvers) r(1);
    await Promise.all(pending);
  });

  test("sweeps expired entries on every write", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 1000);
    for (let i = 0; i < 5; i++)
      await cache.get(`k${i}`, () => Promise.resolve(i));
    expect(cache.size).toBe(5);
    clock.advance(1001);
    await cache.get("fresh", () => Promise.resolve("x"));
    expect(cache.size).toBe(1);
  });

  test("never evicts in-flight entries, even when over the bound", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 60_000);
    const resolvers: Array<(v: number) => void> = [];
    let calls = 0;
    const pending = Array.from(
      { length: CoalescingCache.MAX_ENTRIES },
      (_, i) =>
        cache.get(`p${i}`, () => {
          calls++;
          return new Promise<number>((r) => resolvers.push(r));
        }),
    );
    expect(cache.size).toBe(CoalescingCache.MAX_ENTRIES);
    // Cache is full of in-flight entries; a new write must not evict them.
    expect(await cache.get("extra", () => Promise.resolve(-1))).toBe(-1);
    expect(cache.size).toBe(CoalescingCache.MAX_ENTRIES);
    const again = cache.get("p0", () => {
      calls++;
      return Promise.resolve(-2);
    });
    expect(again).toBe(pending[0]);
    expect(calls).toBe(CoalescingCache.MAX_ENTRIES);
    for (const r of resolvers) r(1);
    await Promise.all(pending);
  });

  test("ttl=0: sequential reads fetch twice, concurrent reads fetch once", async () => {
    const clock = FixedClock("2026-06-10T12:00:00.000Z");
    const cache = new CoalescingCache(clock, 0);
    let n = 0;
    const fn = () => Promise.resolve(++n);
    await cache.get("k", fn);
    await cache.get("k", fn);
    expect(n).toBe(2);

    let m = 0;
    let resolveFn: (v: number) => void = () => {};
    const slow = () =>
      new Promise<number>((r) => {
        m++;
        resolveFn = r;
      });
    const a = cache.get("c", slow);
    const b = cache.get("c", slow);
    expect(m).toBe(1);
    resolveFn(7);
    expect(await Promise.all([a, b])).toEqual([7, 7]);
    await Promise.resolve();
    // Nothing retained after resolution: the next read fetches again.
    const c = cache.get("c", slow);
    expect(m).toBe(2);
    resolveFn(8);
    await c;
  });
});
