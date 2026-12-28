/**
 * task-store/src/lib/single-flight-cache.unit.test.ts
 *
 * SingleFlightCache: concurrent identical calls share one computation, a
 * result is reused for the TTL, failures are never cached, size is bounded.
 */

import { describe, expect, test } from "bun:test";
import { SingleFlightCache } from "./single-flight-cache.ts";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("SingleFlightCache", () => {
  test("N concurrent identical calls run one computation", async () => {
    const cache = new SingleFlightCache<number>({ ttlMs: 1000 });
    const gate = deferred<number>();
    let runs = 0;
    const compute = () => {
      runs++;
      return gate.promise;
    };
    const calls = Array.from({ length: 10 }, () => cache.get("k", compute));
    gate.resolve(7);
    expect(await Promise.all(calls)).toEqual(Array(10).fill(7));
    expect(runs).toBe(1);
  });

  test("a different key never shares a computation or result", async () => {
    const cache = new SingleFlightCache<string>({ ttlMs: 1000 });
    const a = cache.get("a", async () => "A");
    const b = cache.get("b", async () => "B");
    expect([await a, await b]).toEqual(["A", "B"]);
  });

  test("a settled result is reused within the TTL and recomputed after it", async () => {
    let now = 0;
    const cache = new SingleFlightCache<number>({ ttlMs: 15, now: () => now });
    let runs = 0;
    const compute = async () => ++runs;
    expect(await cache.get("k", compute)).toBe(1);
    now = 14;
    expect(await cache.get("k", compute)).toBe(1);
    now = 15;
    expect(await cache.get("k", compute)).toBe(2);
  });

  test("failures are not cached: the in-flight error reaches every waiter, the next call retries", async () => {
    const cache = new SingleFlightCache<number>({ ttlMs: 1000 });
    const gate = deferred<number>();
    let runs = 0;
    const first = cache.get("k", () => {
      runs++;
      return gate.promise;
    });
    const second = cache.get("k", () => {
      runs++;
      return gate.promise;
    });
    gate.reject(new Error("boom"));
    expect((await first.catch((e: Error) => e.message)) as string).toBe("boom");
    expect((await second.catch((e: Error) => e.message)) as string).toBe(
      "boom",
    );
    expect(runs).toBe(1);
    expect(await cache.get("k", async () => 42)).toBe(42);
  });

  test("a synchronous throw is also not cached", async () => {
    const cache = new SingleFlightCache<number>({ ttlMs: 1000 });
    await expect(
      cache.get("k", () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    expect(await cache.get("k", async () => 1)).toBe(1);
  });

  test("size is bounded: the oldest entry is evicted", async () => {
    const cache = new SingleFlightCache<number>({ ttlMs: 1000, maxEntries: 2 });
    let runs = 0;
    const compute = async () => ++runs;
    await cache.get("a", compute);
    await cache.get("b", compute);
    await cache.get("c", compute);
    expect(cache.size).toBe(2);
    await cache.get("a", compute); // evicted: recomputed
    expect(runs).toBe(4);
  });

  test("expired entries are swept so they do not count against the bound", async () => {
    let now = 0;
    const cache = new SingleFlightCache<number>({
      ttlMs: 10,
      maxEntries: 5,
      now: () => now,
    });
    await cache.get("a", async () => 1);
    await cache.get("b", async () => 2);
    now = 100;
    await cache.get("c", async () => 3);
    expect(cache.size).toBe(1);
  });
});
