import { describe, expect, test } from "bun:test";
import {
  parseStatedReasons,
  parseStepsRan,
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

describe("parseStepsRan", () => {
  test("parses one tagged line per step", () => {
    const msg = [
      "Review done.",
      "[step-ran:9.5] no unaddressed findings",
      "  [step-ran:10.4] scan clean",
    ].join("\r\n");
    expect(parseStepsRan(msg)).toEqual([
      { step: "9.5", result: "no unaddressed findings" },
      { step: "10.4", result: "scan clean" },
    ]);
  });

  test("does not read missed-step lines, and vice versa", () => {
    const msg = "[missed-step:6.5] why\n[step-ran:7] ok";
    expect(parseStepsRan(msg)).toEqual([{ step: "7", result: "ok" }]);
    expect(parseStatedReasons(msg)).toEqual([{ step: "6.5", reason: "why" }]);
  });

  test("returns [] for non-strings, empty and malformed lines", () => {
    expect(parseStepsRan(null)).toEqual([]);
    expect(parseStepsRan(undefined)).toEqual([]);
    expect(parseStepsRan(42 as unknown as string)).toEqual([]);
    expect(
      parseStepsRan(
        "[step-ran:] x\n[step-ran:7]\n[step-ran:a b] x\ntext [step-ran:7] x",
      ),
    ).toEqual([]);
  });

  test("scrubs secrets, caps lengths and entries, dedupes first wins", () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const [r] = parseStepsRan(`[step-ran:a] token ${secret} leaked`);
    expect(r?.result).not.toContain(secret);
    const [c] = parseStepsRan(
      `[step-ran:${"s".repeat(200)}] ${"y".repeat(STATED_REASON_MAX_LENGTH + 50)}`,
    );
    expect(c?.step).toHaveLength(STATED_REASON_STEP_MAX_LENGTH);
    expect(c?.result).toHaveLength(STATED_REASON_MAX_LENGTH);
    const lines = Array.from(
      { length: STATED_REASONS_MAX_ENTRIES + 5 },
      (_, i) => `[step-ran:s${i}] r${i}`,
    );
    expect(parseStepsRan(lines.join("\n"))).toHaveLength(
      STATED_REASONS_MAX_ENTRIES,
    );
    expect(parseStepsRan("[step-ran:a] first\n[step-ran:a] second")).toEqual([
      { step: "a", result: "first" },
    ]);
  });
});
