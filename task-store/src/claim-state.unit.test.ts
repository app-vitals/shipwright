import { describe, expect, test } from "bun:test";
import { DEFAULT_CLAIM_TTL_MS } from "./claim-ttl.ts";
import {
  claimState,
  resolveClaimTtlMs,
  withClaimState,
} from "./claim-state.ts";

const TTL = DEFAULT_CLAIM_TTL_MS;
const NOW = new Date("2026-06-01T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

/**
 * Replica of admin's heartbeatFreshness (admin/src/coding/claim-ttl.ts) —
 * task-store cannot import admin, so the thresholds are restated here and the
 * fixture below asserts the two agree.
 */
function adminHeartbeatFreshness(
  claimedAt: string | null,
  heartbeatAt: string | null,
  now: Date,
): "fresh" | "aging" | "stale" | null {
  const ts = heartbeatAt ?? claimedAt;
  if (!ts) return null;
  const ageMs = now.getTime() - new Date(ts).getTime();
  if (ageMs >= TTL) return "stale";
  if (ageMs >= TTL / 2) return "aging";
  return "fresh";
}

describe("resolveClaimTtlMs", () => {
  test("defaults to DEFAULT_CLAIM_TTL_MS", () => {
    expect(resolveClaimTtlMs({})).toBe(DEFAULT_CLAIM_TTL_MS);
  });
  test("honours SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS", () => {
    expect(
      resolveClaimTtlMs({ SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS: "1000" }),
    ).toBe(1000);
  });
});

describe("claimState", () => {
  const ages: Array<[string, number, "fresh" | "aging" | "stale"]> = [
    ["0", 0, "fresh"],
    ["TTL/2-1", TTL / 2 - 1, "fresh"],
    ["TTL/2", TTL / 2, "aging"],
    ["TTL-1", TTL - 1, "aging"],
    ["TTL (boundary: stale)", TTL, "stale"],
    ["TTL+1", TTL + 1, "stale"],
  ];

  for (const [label, age, expected] of ages) {
    test(`age ${label} -> ${expected}, agrees with admin heartbeatFreshness`, () => {
      const ts = ago(age);
      const got = claimState(null, ts, NOW, TTL);
      expect(got.claimState).toBe(expected);
      expect(got.claimState as string | null).toBe(
        adminHeartbeatFreshness(null, ts, NOW),
      );
      expect(got.claimExpiresAt).toBe(
        new Date(new Date(ts).getTime() + TTL).toISOString(),
      );
    });
  }

  test("no timestamp -> none / null expiry (admin: null)", () => {
    expect(claimState(null, null, NOW, TTL)).toEqual({
      claimState: "none",
      claimExpiresAt: null,
    });
    expect(adminHeartbeatFreshness(null, null, NOW)).toBeNull();
    expect(claimState(undefined, undefined, NOW, TTL).claimState).toBe("none");
  });

  test("heartbeatAt wins over claimedAt; falls back to claimedAt", () => {
    expect(claimState(ago(TTL * 2), ago(10), NOW, TTL).claimState).toBe(
      "fresh",
    );
    expect(claimState(ago(TTL * 2), null, NOW, TTL).claimState).toBe("stale");
  });

  test("age == TTL is stale (admin) even though agent isActivelyClaimed keeps it active", () => {
    expect(claimState(null, ago(TTL), NOW, TTL).claimState).toBe("stale");
  });

  test("unparseable timestamp -> none", () => {
    expect(claimState("garbage", null, NOW, TTL).claimState).toBe("none");
  });

  test("future timestamp (clock skew) -> fresh", () => {
    expect(
      claimState(null, new Date(NOW.getTime() + 5000).toISOString(), NOW, TTL)
        .claimState,
    ).toBe("fresh");
  });

  test("accepts Date timestamps (Prisma rows)", () => {
    expect(
      claimState(null, new Date(NOW.getTime() - 1), NOW, TTL).claimState,
    ).toBe("fresh");
  });
});

describe("withClaimState", () => {
  test("adds both fields, preserving the record", () => {
    const rec = { id: "a", claimedAt: ago(5), heartbeatAt: null };
    const out = withClaimState(rec, NOW, TTL);
    expect(out.id).toBe("a");
    expect(out.claimState).toBe("fresh");
    expect(typeof out.claimExpiresAt).toBe("string");
  });
  test("partial record with neither timestamp key is returned untouched", () => {
    const rec: { id: string; claimedAt?: string } = { id: "a" };
    expect(withClaimState(rec, NOW, TTL) as unknown).toBe(rec);
  });
  test("unclaimed full record -> none", () => {
    const out = withClaimState(
      { claimedAt: null, heartbeatAt: null },
      NOW,
      TTL,
    );
    expect(out.claimState).toBe("none");
    expect(out.claimExpiresAt).toBeNull();
  });
});
