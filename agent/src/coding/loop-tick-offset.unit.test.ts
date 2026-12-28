import { describe, expect, test } from "bun:test";
import {
  LOOP_TICK_OFFSET_WINDOW_MS,
  loopTickOffsetMs,
} from "./loop-tick-offset.ts";

describe("loopTickOffsetMs", () => {
  test("is deterministic for the same agent id", () => {
    expect(loopTickOffsetMs("agent-a")).toBe(loopTickOffsetMs("agent-a"));
  });

  test("stays within [0, 20s) and spreads different ids", () => {
    const offsets = new Set<number>();
    for (let i = 0; i < 200; i++) {
      const o = loopTickOffsetMs(`cm${i}agentid`);
      expect(o).toBeGreaterThanOrEqual(0);
      expect(o).toBeLessThan(LOOP_TICK_OFFSET_WINDOW_MS);
      offsets.add(o);
    }
    expect(offsets.size).toBeGreaterThan(150);
  });

  test("returns 0 for a missing or empty agent id", () => {
    expect(loopTickOffsetMs(undefined)).toBe(0);
    expect(loopTickOffsetMs("")).toBe(0);
  });
});
