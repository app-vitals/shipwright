/** Matching with a judge double: no model, no files. */
import { describe, expect, it } from "bun:test";
import type { Case } from "./format.ts";
import type { Judge } from "./judge.ts";
import { type JudgeCache, memoryCache } from "./judge-cache.ts";
import { judgeRecords } from "./judge-findings.ts";
import type { UnitRecord } from "./record.ts";
import { cleanCase, defectCase } from "./test-cases.ts";

const DIFF = "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n";
const cases = [defectCase(), cleanCase()] as unknown as Case[];

const finding = (extra: object = {}) => ({
  title: "Made-up title",
  file: "src/a.ts",
  line: 5,
  severity: "important",
  confidence: 80,
  category: "bug",
  description: "Made-up description.",
  ...extra,
});

const record = (
  caseId: string,
  findings: object[],
  extra: Partial<UnitRecord> = {},
) =>
  ({
    caseId,
    reviewerId: "reviewer-one",
    model: "model-a",
    repetition: 1,
    status: "ok",
    rawResponse: JSON.stringify({ findings, recommendation: "COMMENT" }),
    ...extra,
  }) as UnitRecord;

function double(decision: "yes" | "no", promptHash = "h1", model = "m") {
  const prompts: string[] = [];
  const judge: Judge = {
    identity: { version: "1", model, promptHash },
    ask: async (prompt) => {
      prompts.push(prompt);
      return { decision, reportedModel: "model-reported", costUsd: 0 };
    },
  };
  return { judge, prompts };
}

const run = (
  records: UnitRecord[],
  judge: Judge,
  cache: JudgeCache = memoryCache(),
) =>
  judgeRecords({
    records,
    cases,
    judge,
    cache,
    diffOf: async () => DIFF,
  });

describe("judgeRecords", () => {
  // The label covers lines 2 to 3.
  it("counts a confirmed finding 2 lines from a label as a catch", async () => {
    const { judge } = double("yes");
    const { findings } = await run([record("case-001", [finding()])], judge);
    expect(findings[0]).toMatchObject({
      caseId: "case-001",
      reviewerId: "reviewer-one",
      model: "model-a",
      repetition: 1,
      index: 0,
      confidence: 80,
      category: "bug",
      pointedAtRightPlace: true,
      caught: true,
      caughtLabels: [0],
      falseAlarm: null,
    });
  });

  it("counts it only as pointed at the right place on a judge no", async () => {
    const { judge } = double("no");
    const { findings } = await run([record("case-001", [finding()])], judge);
    expect(findings[0]).toMatchObject({
      pointedAtRightPlace: true,
      caught: false,
      caughtLabels: [],
    });
  });

  it("never catches from another file, and does not ask", async () => {
    const { judge, prompts } = double("yes");
    const { findings } = await run(
      [record("case-001", [finding({ file: "src/b.ts", line: 2 })])],
      judge,
    );
    expect(findings[0]).toMatchObject({
      pointedAtRightPlace: false,
      caught: false,
    });
    expect(prompts).toHaveLength(0);
  });

  it("judges false alarms on a clean case", async () => {
    const records = [record("case-002", [finding()])];
    const rejected = await run(records, double("no").judge);
    expect(rejected.findings[0]?.falseAlarm).toBe(true);
    const accepted = await run(records, double("yes").judge);
    expect(accepted.findings[0]?.falseAlarm).toBe(false);
    expect(accepted.decisions[0]).toMatchObject({
      question: "real-problem",
      label: null,
      decision: "yes",
    });
  });

  it("makes no judge call on a second scoring with a warm cache", async () => {
    const cache = memoryCache();
    const records = [
      record("case-001", [finding()]),
      record("case-002", [finding()]),
    ];
    const first = double("yes");
    const before = await run(records, first.judge, cache);
    expect(first.prompts).toHaveLength(2);
    const second = double("no");
    const after = await run(records, second.judge, cache);
    expect(second.prompts).toHaveLength(0);
    expect(after).toEqual(before);
  });

  it("asks once for one finding returned by two reviewers", async () => {
    const { judge, prompts } = double("yes");
    const { findings, decisions } = await run(
      [
        record("case-001", [finding()]),
        record("case-001", [finding()], { reviewerId: "reviewer-two" }),
      ],
      judge,
    );
    expect(prompts).toHaveLength(1);
    expect(decisions).toHaveLength(1);
    expect(findings.map((f) => f.caught)).toEqual([true, true]);
  });

  it("asks again when the judge, the finding, the label or the diff changes", async () => {
    const cache = memoryCache();
    const records = [record("case-001", [finding()])];
    await run(records, double("yes").judge, cache);

    for (const other of [
      double("yes", "h2"),
      double("yes", "h1", "other-model"),
    ]) {
      await run(records, other.judge, cache);
      expect(other.prompts).toHaveLength(1);
    }
    const changedFinding = double("yes");
    await run(
      [record("case-001", [finding({ description: "Another." })])],
      changedFinding.judge,
      cache,
    );
    expect(changedFinding.prompts).toHaveLength(1);

    const relabelled = structuredClone(cases);
    (relabelled[0]?.labels?.[0] as { description: string }).description =
      "Fixed.";
    for (const input of [
      { cases: relabelled, diffOf: async () => DIFF },
      { cases, diffOf: async () => `${DIFF}+z\n` },
    ]) {
      const again = double("yes");
      await judgeRecords({ records, judge: again.judge, cache, ...input });
      expect(again.prompts).toHaveLength(1);
    }
  });

  it("shows the judge only the part of the diff at the label or finding", async () => {
    const big = "f".repeat(40_000);
    const file = (name: string) =>
      `diff --git a/src/${name}.ts b/src/${name}.ts\n--- a/src/${name}.ts\n+++ b/src/${name}.ts\n` +
      `@@ -2 +2 @@\n-old\n+${name}-near ${big}\n@@ -900 +900 @@\n-old\n+${name}-far ${big}\n`;
    const { judge, prompts } = double("yes");
    const { decisions } = await judgeRecords({
      records: [
        record("case-001", [finding()]),
        record("case-002", [finding({ file: "src/b.ts", line: 900 })]),
      ],
      cases,
      judge,
      cache: memoryCache(),
      diffOf: async () => file("a") + file("b"),
    });
    const shown = prompts.map((prompt) =>
      ["a-near", "a-far", "b-near", "b-far"].filter((t) => prompt.includes(t)),
    );
    expect(shown).toEqual([["a-near"], ["b-far"]]);
    expect(decisions[0]?.diff).toContain("a-near");
    expect(decisions[0]?.diff).not.toContain("b-near");
  });

  it("records which of several labels a finding caught", async () => {
    const two = structuredClone(cases);
    const [first] = two[0]?.labels ?? [];
    if (!first) throw new Error("the case has no label");
    two[0]?.labels?.push({
      ...first,
      lines: { start: 50, end: 51 },
      description: "The second defect.",
    });
    const { judge, prompts } = double("yes");
    const { findings } = await judgeRecords({
      records: [record("case-001", [finding({ line: 50 }), finding()])],
      cases: two,
      judge,
      cache: memoryCache(),
      diffOf: async () => DIFF,
    });
    expect(findings.map((f) => f.caughtLabels)).toEqual([[1], [0]]);
    expect(prompts[0]).toContain("The second defect.");
    expect(prompts[0]).not.toContain(first.description);
  });

  it("refuses an ok record that holds no valid answer", async () => {
    for (const rawResponse of [
      "not JSON",
      undefined,
      JSON.stringify({ recommendation: "COMMENT" }),
      JSON.stringify({ findings: [{}], recommendation: "COMMENT" }),
    ]) {
      const { judge, prompts } = double("yes");
      const corrupt = record("case-001", [], { rawResponse });
      await expect(run([corrupt], judge)).rejects.toThrow(
        "holds no valid answer",
      );
      expect(prompts).toHaveLength(0);
    }
  });

  it("takes no findings from a failed unit", async () => {
    const { judge } = double("yes");
    const failed = record("case-001", [finding()], { status: "failed" });
    expect((await run([failed], judge)).findings).toEqual([]);
  });

  it("refuses a record of a case the set does not hold", async () => {
    const { judge } = double("yes");
    await expect(run([record("case-999", [])], judge)).rejects.toThrow(
      "case-999",
    );
  });
});
