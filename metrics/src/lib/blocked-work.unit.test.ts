/**
 * metrics/src/lib/blocked-work.unit.test.ts
 * Unit: collapsing of raw block reason texts and shaping of the blocked-work
 * figures from the task store's block-episode summary. Pure; no I/O.
 */

import { describe, expect, test } from "bun:test";
import {
  buildBlockedWork,
  collapseReasonText,
  createReasonTextCounter,
} from "./blocked-work.ts";
import type { BlockSummaryRecord } from "./task-store-client.ts";

const group = (key: string, episodes: number, open = 0) => ({
  key,
  episodes,
  groupKeys: 0,
  open,
  totalDurationMs: episodes * 1000,
  medianDurationMs: 1000,
  p90DurationMs: 2000,
});

describe("collapseReasonText", () => {
  test("two commit ids give one text", () => {
    const a = collapseReasonText("patch dispatch made no progress at abc1234");
    const b = collapseReasonText("patch dispatch made no progress at def5678");
    expect(a).toBe(b);
    expect(a).toBe("patch dispatch made no progress at <n>");
  });

  test("full shas, numbers and all-digit short shas collapse alike", () => {
    const full = "a".repeat(20) + "1".repeat(20);
    expect(collapseReasonText(`failed at ${full}`)).toBe("failed at <n>");
    expect(collapseReasonText("failed at 1234567")).toBe("failed at <n>");
    expect(collapseReasonText("PR #12 failed 3 times")).toBe(
      "PR #<n> failed <n> times",
    );
  });

  test("words made of hex letters are kept, and whitespace is normalised", () => {
    expect(collapseReasonText("  the  build was\ndefaced ")).toBe(
      "the build was defaced",
    );
  });
});

describe("createReasonTextCounter", () => {
  test("counts collapsed texts, most frequent first, ties by text, capped", () => {
    const counter = createReasonTextCounter();
    for (const t of ["b at abc1234", "b at def5678", "z", "a", null, "  "]) {
      counter.add(t);
    }
    expect(counter.top(2)).toEqual([
      { text: "b at <n>", count: 2 },
      { text: "a", count: 1 },
    ]);
  });
});

describe("buildBlockedWork", () => {
  const summary: BlockSummaryRecord = {
    byReasonCode: [
      {
        ...group("main_red", 3, 1),
        category: "ci",
        resolver: "either",
      },
      {
        ...group("unclassified", 2, 1),
        category: "unnamed",
        resolver: "unknown",
      },
      { ...group("ci_flaky", 1), category: "ci", resolver: "automation" },
    ],
    byResolver: [],
    byEndedBy: [],
    byCategory: [group("ci", 4, 1), group("unnamed", 2, 1)],
    trend: [
      {
        weekStart: "2026-06-01",
        categories: [
          { category: "ci", episodes: 4, totalDurationMs: 4000 },
          { category: "unnamed", episodes: 2, totalDurationMs: 2000 },
        ],
      },
      { weekStart: "2026-06-08", categories: [] },
    ],
  };

  test("headline, categories with their codes, and weekly totals", () => {
    const out = buildBlockedWork(summary, [{ text: "x", count: 2 }], 3);
    expect(out.headline).toEqual({
      blocks: 6,
      openNow: 2,
      named: { count: 4, total: 6, ratio: 4 / 6 },
    });
    expect(out.categories.map((c) => c.category)).toEqual(["ci", "unnamed"]);
    expect(out.categories[0]).toMatchObject({
      episodes: 4,
      open: 1,
      totalDurationMs: 4000,
      medianDurationMs: 1000,
      p90DurationMs: 2000,
    });
    expect(out.categories[0]?.codes.map((c) => [c.code, c.resolver])).toEqual([
      ["main_red", "either"],
      ["ci_flaky", "automation"],
    ]);
    expect(out.trend.map((w) => [w.weekStart, w.blocks, w.unnamed])).toEqual([
      ["2026-06-01", 6, 2],
      ["2026-06-08", 0, 0],
    ]);
    expect(out.unnamedTexts).toEqual([{ text: "x", count: 2 }]);
    expect(out.waitingOnDependency).toBe(3);
  });

  test("an empty summary has a null named ratio", () => {
    const empty: BlockSummaryRecord = {
      byReasonCode: [],
      byResolver: [],
      byEndedBy: [],
      byCategory: [],
      trend: [],
    };
    expect(buildBlockedWork(empty, [], 0).headline).toEqual({
      blocks: 0,
      openNow: 0,
      named: { count: 0, total: 0, ratio: null },
    });
  });

  test("a code group from an older task store has a null resolver", () => {
    const old = {
      ...summary,
      byReasonCode: [{ ...group("main_red", 1), category: "ci" as const }],
    } as unknown as BlockSummaryRecord;
    expect(
      buildBlockedWork(old, [], 0).categories[0]?.codes[0]?.resolver,
    ).toBeNull();
  });
});
