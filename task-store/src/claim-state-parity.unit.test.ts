/**
 * Source-text parity: claimState() must keep the thresholds of the two rules
 * it replaces — admin's heartbeatFreshness and the agent's isActivelyClaimed.
 * task-store cannot import either, so the real sources are read as text and
 * the comparison operators asserted. If either source changes, this fails.
 *
 * Documented difference: at age === TTL the agent's isActivelyClaimed still
 * treats the claim as active (`>=` cutoff) while claimState / admin say
 * `stale`. This 1 ms boundary difference is intentional (resolved in admin's
 * favour); the test pins it so it cannot drift silently.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { claimState } from "./claim-state.ts";

const root = resolve(import.meta.dir, "../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf8");

function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = src.indexOf("\n}\n", start);
  expect(end).toBeGreaterThan(start);
  return src.slice(start, end);
}

const NOW = new Date("2026-06-01T12:00:00.000Z");
const TTL = 1000;
const at = (ageMs: number) => new Date(NOW.getTime() - ageMs).toISOString();

describe("admin heartbeatFreshness parity", () => {
  const body = fnBody(
    read("admin/src/coding/admin-ui-work-item-pages.ts"),
    "export function heartbeatFreshness(",
  );

  test("uses heartbeatAt ?? claimedAt", () => {
    expect(body).toContain("heartbeatAt ?? claimedAt");
  });

  test("stale at age >= TTL, aging at age >= TTL/2", () => {
    expect(body).toMatch(/ageMs >= DEFAULT_CLAIM_TTL_MS\) return "stale"/);
    expect(body).toMatch(/ageMs >= DEFAULT_CLAIM_TTL_MS \/ 2\) return "aging"/);
  });

  test("claimState matches those boundaries", () => {
    expect(claimState(null, at(TTL), NOW, TTL).claimState).toBe("stale");
    expect(claimState(null, at(TTL - 1), NOW, TTL).claimState).toBe("aging");
    expect(claimState(null, at(TTL / 2), NOW, TTL).claimState).toBe("aging");
    expect(claimState(null, at(TTL / 2 - 1), NOW, TTL).claimState).toBe(
      "fresh",
    );
  });
});

describe("agent isActivelyClaimed parity", () => {
  const body = fnBody(
    read("agent/src/coding/pr-state-reconciler.ts"),
    "function isActivelyClaimed(",
  );

  test("uses heartbeatAt ?? claimedAt", () => {
    expect(body).toContain("record.heartbeatAt ?? record.claimedAt");
  });

  test("active when timestamp >= now - TTL (inclusive cutoff)", () => {
    expect(body).toContain("now().getTime() - claimTtlMs");
    expect(body).toMatch(/getTime\(\) >= cutoff/);
  });

  test("documented boundary: age === TTL is active for agent, stale for claimState", () => {
    // Agent rule: active iff ts >= now - TTL, i.e. age <= TTL.
    const agentActive = (age: number) =>
      NOW.getTime() - age >= NOW.getTime() - TTL;
    expect(agentActive(TTL)).toBe(true);
    expect(claimState(null, at(TTL), NOW, TTL).claimState).toBe("stale");
    // Everywhere else they agree: active <=> not stale.
    for (const age of [0, TTL / 2, TTL - 1, TTL + 1, TTL * 2]) {
      expect(agentActive(age)).toBe(
        claimState(null, at(age), NOW, TTL).claimState !== "stale",
      );
    }
  });
});
