import { describe, expect, test } from "bun:test";
import { startClaimHeartbeat } from "./claim-heartbeat.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Upper bound for a renewal to happen; the test runner's default timeout is 5s. */
const RENEWAL_WAIT_MS = 3000;

/** Rejects with a clear message if `renewed` does not settle within RENEWAL_WAIT_MS. */
function untilRenewed(renewed: Promise<void>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new Error(`timed out after ${RENEWAL_WAIT_MS}ms waiting for ${what}`),
        ),
      RENEWAL_WAIT_MS,
    );
  });
  return Promise.race([renewed, limit]).finally(() => clearTimeout(timer));
}

/** A promise the test resolves from inside the heartbeat callback on a given renewal. */
function secondRenewal() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("startClaimHeartbeat", () => {
  test("renews the task on every interval until stopped", async () => {
    const calls: string[] = [];
    const second = secondRenewal();
    const stop = startClaimHeartbeat(
      async (id) => {
        calls.push(id);
        if (calls.length === 2) second.resolve();
      },
      "T-1",
      10,
    );
    try {
      await untilRenewed(second.promise, "the second renewal");
    } finally {
      stop();
    }
    const n = calls.length;
    expect(n).toBeGreaterThanOrEqual(2);
    expect(new Set(calls)).toEqual(new Set(["T-1"]));
    await sleep(40);
    expect(calls.length).toBe(n);
  });

  test("a failed renewal is logged and does not stop later renewals", async () => {
    let calls = 0;
    const second = secondRenewal();
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => warnings.push(String(m));
    let stop: (() => void) | undefined;
    try {
      stop = startClaimHeartbeat(
        async () => {
          calls += 1;
          if (calls === 2) second.resolve();
          throw new Error("boom");
        },
        "T-2",
        10,
      );
      await untilRenewed(second.promise, "the second renewal after a failure");
    } finally {
      stop?.();
      console.warn = orig;
    }
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(warnings[0]).toContain("periodic heartbeatTask failed for T-2");
  });
});
