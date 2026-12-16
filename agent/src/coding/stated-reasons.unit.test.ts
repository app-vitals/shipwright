import { describe, expect, test } from "bun:test";
import {
  parseStatedReasons,
  STATED_REASON_MAX_LENGTH,
  STATED_REASON_STEP_MAX_LENGTH,
  STATED_REASONS_MAX_ENTRIES,
} from "./stated-reasons.ts";

describe("parseStatedReasons", () => {
  test("parses one tagged line per step", () => {
    const msg = [
      "Review done.",
      "[missed-step:shipwright:code-reviewer] ran out of time",
      "[missed-step:6.5] diff was docs-only",
    ].join("\n");
    expect(parseStatedReasons(msg)).toEqual([
      { step: "shipwright:code-reviewer", reason: "ran out of time" },
      { step: "6.5", reason: "diff was docs-only" },
    ]);
  });

  test("returns [] for null, undefined, empty and untagged text", () => {
    expect(parseStatedReasons(null)).toEqual([]);
    expect(parseStatedReasons(undefined)).toEqual([]);
    expect(parseStatedReasons("")).toEqual([]);
    expect(parseStatedReasons("just a summary")).toEqual([]);
  });

  test("ignores malformed lines", () => {
    const msg = [
      "[missed-step:] no step",
      "[missed-step:6.5]",
      "[missed-step:6.5]    ",
      "[missed-step 6.5] wrong shape",
      "[missed-step:a b] whitespace in step",
      "[missed-step:a]b] bracket in step",
      "missed-step:6.5 no brackets",
      "text before [missed-step:6.5] not at line start",
      "[missed-step:7.1] valid one",
    ].join("\n");
    expect(parseStatedReasons(msg)).toEqual([
      { step: "7.1", reason: "valid one" },
    ]);
  });

  test("tolerates leading whitespace and CRLF", () => {
    expect(parseStatedReasons("  [missed-step:a] why\r\nx")).toEqual([
      { step: "a", reason: "why" },
    ]);
  });

  test("scrubs secrets before capping", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const [r] = parseStatedReasons(`[missed-step:a] token ${secret} leaked`);
    expect(r?.reason).not.toContain(secret);
    // A secret straddling the cap is masked, not half-kept.
    const padded = `${"x".repeat(STATED_REASON_MAX_LENGTH - 5)} ${secret}`;
    const [p] = parseStatedReasons(`[missed-step:a] ${padded}`);
    expect(p?.reason.length).toBeLessThanOrEqual(STATED_REASON_MAX_LENGTH);
    expect(p?.reason).not.toContain("ghp_");
  });

  test("caps step and reason lengths", () => {
    const longStep = "s".repeat(STATED_REASON_STEP_MAX_LENGTH + 50);
    const [r] = parseStatedReasons(
      `[missed-step:${longStep}] ${"y".repeat(STATED_REASON_MAX_LENGTH + 50)}`,
    );
    expect(r?.step).toHaveLength(STATED_REASON_STEP_MAX_LENGTH);
    expect(r?.reason).toHaveLength(STATED_REASON_MAX_LENGTH);
  });

  test("caps entries and dedupes by step, first wins", () => {
    const lines = Array.from(
      { length: STATED_REASONS_MAX_ENTRIES + 10 },
      (_, i) => `[missed-step:s${i}] r${i}`,
    );
    expect(parseStatedReasons(lines.join("\n"))).toHaveLength(
      STATED_REASONS_MAX_ENTRIES,
    );
    expect(
      parseStatedReasons("[missed-step:a] first\n[missed-step:a] second"),
    ).toEqual([{ step: "a", reason: "first" }]);
  });

  test("never throws on non-string input", () => {
    expect(parseStatedReasons(42 as unknown as string)).toEqual([]);
  });
});
