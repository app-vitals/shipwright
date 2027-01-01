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

describe("several markers on one line", () => {
  test("splits step-ran entries on middle-dot separators", () => {
    const msg = [
      "[step-ran:1a] own PR · [step-ran:1b] no in-flight siblings · [step-ran:2a] approved",
      "[step-ran:3a] clean",
    ].join("\n");
    expect(parseStepsRan(msg)).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "no in-flight siblings" },
      { step: "2a", result: "approved" },
      { step: "3a", result: "clean" },
    ]);
  });

  test("reads markers split over two lines that each carry several", () => {
    const msg = [
      "[step-ran:1a] own PR · [step-ran:1b] no siblings",
      "[step-ran:2a] approved · [step-ran:2b] posted",
    ].join("\n");
    expect(parseStepsRan(msg)).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "no siblings" },
      { step: "2a", result: "approved" },
      { step: "2b", result: "posted" },
    ]);
  });

  test("splits entries on spaces only", () => {
    const msg =
      "[step-ran:1a] authored by us [step-ran:1b] bundle complete [step-ran:2a] approved";
    expect(parseStepsRan(msg)).toEqual([
      { step: "1a", result: "authored by us" },
      { step: "1b", result: "bundle complete" },
      { step: "2a", result: "approved" },
    ]);
  });

  test("splits missed-step reasons on other listed separators", () => {
    const msg =
      "[missed-step:1a] why | [missed-step:1b] more, here ; [missed-step:1c] last ,";
    expect(parseStatedReasons(msg)).toEqual([
      { step: "1a", reason: "why" },
      { step: "1b", reason: "more, here" },
      { step: "1c", reason: "last ," },
    ]);
  });

  test("reads markers from lines that start with a marker, not continuation lines", () => {
    const msg = [
      "[step-ran:1a] own PR · [step-ran:1b] x",
      "continued text [step-ran:2a] ignored",
      "  [missed-step:3a] why · [missed-step:3b] also",
    ].join("\n");
    expect(parseStepsRan(msg)).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "x" },
    ]);
    expect(parseStatedReasons(msg)).toEqual([
      { step: "3a", reason: "why" },
      { step: "3b", reason: "also" },
    ]);
  });

  test("a marker with empty text yields no entry", () => {
    expect(parseStepsRan("[step-ran:1a] [step-ran:1b] ok")).toEqual([
      { step: "1b", result: "ok" },
    ]);
  });

  test("a final marker with no text still ends the entry before it", () => {
    expect(parseStepsRan("[step-ran:1a] ok · [step-ran:1b]")).toEqual([
      { step: "1a", result: "ok" },
    ]);
  });

  test("step-ran followed by missed-step: missed-step counts and ends the result", () => {
    const msg = "[step-ran:1a] done · [missed-step:2b] skipped because X";
    expect(parseStepsRan(msg)).toEqual([{ step: "1a", result: "done" }]);
    expect(parseStatedReasons(msg)).toEqual([
      { step: "2b", reason: "skipped because X" },
    ]);
    expect(parseStepsRan("[step-ran:1a] done [missed-step:2b] why")).toEqual([
      { step: "1a", result: "done" },
    ]);
  });

  test("a missed-step reason that mentions a step-ran marker credits nothing", () => {
    const msg = "[missed-step:6.5] skipped, see [step-ran:9.5] earlier";
    expect(parseStatedReasons(msg)).toEqual([
      { step: "6.5", reason: "skipped, see [step-ran:9.5] earlier" },
    ]);
    expect(parseStepsRan(msg)).toEqual([]);
    expect(parseStepsRan("[missed-step:6.5] why · [step-ran:9.5] ok")).toEqual(
      [],
    );
    // Even when the missed-step marker itself is malformed.
    expect(
      parseStepsRan("[step-ran:1a] x [missed-step:2b]: see [step-ran:9.5] ok"),
    ).toEqual([
      { step: "1a", result: "x [missed-step:2b]: see [step-ran:9.5] ok" },
    ]);
  });
});

describe("markers wrapped in backticks", () => {
  test("reads a whole line wrapped in backticks and drops the wrapping ticks", () => {
    expect(parseStepsRan("`[step-ran:7] ok`")).toEqual([
      { step: "7", result: "ok" },
    ]);
  });

  test("reads a wrapped marker alone and drops its ticks", () => {
    expect(parseStepsRan("`[step-ran:7]` plain text")).toEqual([
      { step: "7", result: "plain text" },
    ]);
  });

  test("keeps inline code inside a wrapped whole line", () => {
    expect(parseStepsRan("`[step-ran:8] ran `bun test` fine`")).toEqual([
      { step: "8", result: "ran `bun test` fine" },
    ]);
  });

  test("keeps inline code at the end of an unwrapped line", () => {
    expect(parseStepsRan("[step-ran:8] ran `bun test`")).toEqual([
      { step: "8", result: "ran `bun test`" },
    ]);
  });

  test("keeps inline code at the start of an unwrapped line", () => {
    expect(parseStepsRan("[step-ran:8] `bun test` passed")).toEqual([
      { step: "8", result: "`bun test` passed" },
    ]);
  });

  test("keeps inline code at the end of a wrapped marker's text", () => {
    expect(parseStepsRan("`[step-ran:8]` ran `bun test`")).toEqual([
      { step: "8", result: "ran `bun test`" },
    ]);
  });

  test("keeps inline code at the start of a wrapped marker's text", () => {
    expect(parseStepsRan("`[step-ran:8]` `bun test` ok")).toEqual([
      { step: "8", result: "`bun test` ok" },
    ]);
  });

  test("keeps the inner tick when a wrapped line ends in inline code", () => {
    expect(parseStepsRan("`[step-ran:8] ran `bun test``")).toEqual([
      { step: "8", result: "ran `bun test`" },
    ]);
  });

  test("reads several markers on a wrapped line, whole-line wrapped", () => {
    expect(
      parseStepsRan("`[step-ran:1a] own PR · [step-ran:1b] no siblings`"),
    ).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "no siblings" },
    ]);
  });

  test("reads several segments that are each wrapped", () => {
    expect(
      parseStepsRan(
        "`[step-ran:1a] own PR` · `[step-ran:1b] no siblings` · `[step-ran:2a] approved`",
      ),
    ).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "no siblings" },
      { step: "2a", result: "approved" },
    ]);
  });

  test("reads several markers that are each wrapped alone", () => {
    expect(
      parseStepsRan("`[step-ran:1a]` own PR · `[step-ran:1b]` no siblings"),
    ).toEqual([
      { step: "1a", result: "own PR" },
      { step: "1b", result: "no siblings" },
    ]);
  });

  test("applies the missed-step rule to wrapped markers", () => {
    const msg =
      "`[step-ran:1a]` x `[missed-step:2b]` why · `[step-ran:9.5]` ok";
    expect(parseStepsRan(msg)).toEqual([{ step: "1a", result: "x" }]);
    expect(parseStatedReasons(msg)).toEqual([
      { step: "2b", reason: "why · `[step-ran:9.5]` ok" },
    ]);
    expect(
      parseStatedReasons(
        "`[missed-step:6.5] skipped, see `[step-ran:9.5]` earlier`",
      ),
    ).toEqual([
      { step: "6.5", reason: "skipped, see `[step-ran:9.5]` earlier" },
    ]);
  });

  test("ignores a backticked marker that follows ordinary text", () => {
    expect(parseStepsRan("text `[step-ran:7]` ok")).toEqual([]);
    expect(parseStatedReasons("see `[missed-step:6.5]` why")).toEqual([]);
    expect(parseStepsRan("`code` [step-ran:7] ok")).toEqual([]);
  });

  test("ignores a marker with a closing tick but no opening tick", () => {
    expect(parseStepsRan("[step-ran:7]` ok")).toEqual([]);
  });
});

describe("backtick wraps with inline code and bare markers", () => {
  test("keeps inline code ending an earlier entry of a wrapped line", () => {
    expect(
      parseStepsRan("`[step-ran:1a] ran `bun test` · [step-ran:1b] ok`"),
    ).toEqual([
      { step: "1a", result: "ran `bun test`" },
      { step: "1b", result: "ok" },
    ]);
  });

  test("keeps inline code when the opening tick is never closed", () => {
    expect(parseStepsRan("`[step-ran:8] ran `bun test`")).toEqual([
      { step: "8", result: "ran `bun test`" },
    ]);
  });

  test("a final marker with no text still ends the entry on a wrapped line", () => {
    expect(parseStepsRan("`[step-ran:1a] ok · [step-ran:1b]`")).toEqual([
      { step: "1a", result: "ok" },
    ]);
  });
});
