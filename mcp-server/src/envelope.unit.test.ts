import { describe, expect, test } from "bun:test";
import { buildEnvelope, MAX_RESULT_BYTES } from "./envelope.ts";

const asOf = "2026-01-01T00:00:00.000Z";

describe("buildEnvelope", () => {
  test("within cap: no truncated flag, fields populated", () => {
    const env = buildEnvelope({
      data: [1, 2, 3],
      filters: { repo: ["a/x"] },
      asOf,
      total: 10,
      nextCursor: "c1",
      notes: ["hi"],
    });
    expect(env).toEqual({
      data: [1, 2, 3],
      filters: { repo: ["a/x"] },
      asOf,
      total: 10,
      returned: 3,
      nextCursor: "c1",
      notes: ["hi"],
    });
    expect("truncated" in env).toBe(false);
  });

  test("defaults", () => {
    const env = buildEnvelope({ data: { a: 1 }, asOf });
    expect(env.total).toBeNull();
    expect(env.nextCursor).toBeNull();
    expect(env.returned).toBe(1);
    expect(env.notes).toEqual([]);
  });

  test("oversize array drops trailing items, sets truncated and note", () => {
    const data = Array.from({ length: 1000 }, (_, i) => ({
      i,
      pad: "x".repeat(200),
    }));
    const env = buildEnvelope({ data, asOf, total: 1000, notes: ["n"] });
    expect(env.truncated).toBe(true);
    expect(env.returned).toBe((env.data as unknown[]).length);
    expect(env.returned).toBeLessThan(1000);
    expect(env.returned).toBeGreaterThan(0);
    expect((env.data as { i: number }[])[0]!.i).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(env))).toBeLessThanOrEqual(
      MAX_RESULT_BYTES,
    );
    expect(env.notes[0]).toBe("n");
    expect(env.notes.some((n) => n.includes("truncated"))).toBe(true);
    expect(env.total).toBe(1000);
  });

  test("custom cap and non-array oversize", () => {
    const env = buildEnvelope({ data: { big: "x".repeat(500) }, asOf }, 200);
    expect(env.truncated).toBe(true);
    expect(env.notes.length).toBe(1);
  });
});
