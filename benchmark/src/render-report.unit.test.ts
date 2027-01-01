/**
 * The report over made-up scores: what each form holds, that nothing of a
 * reviewer that is not publishable reaches the public one, and that the
 * Markdown tables say what the JSON says.
 */
import { describe, expect, test } from "bun:test";
import type { CheckFile } from "./check-file.ts";
import {
  buildReport,
  MIN_AREA_CASES,
  type Report,
  renderMarkdown,
  type SummaryRow,
} from "./render-report.ts";
import type { Rate, Row } from "./scoring.ts";
import { fixtureScores, HIDDEN, OPEN, scoresOf } from "./test-scores.ts";

const PRIVATE_LINE = "private, not for publication";
const CAUTION = "proof of concept";

const both = await scoresOf();
// As scored without the other: it can be in no group then.
const alone = await scoresOf({ reviewers: [OPEN], groups: [] });

const built = (scores: typeof both, form: "public" | "private") => {
  const report = buildReport(scores, form);
  if (!report) throw new Error("no report");
  return report;
};
const text = (report: Report) =>
  `${renderMarkdown(report)}\n${JSON.stringify(report, null, 2)}`;

/** The table under a heading as cells, its head first. */
function wholeTable(markdown: string, heading: string): string[][] {
  const [, after = ""] = markdown.split(`\n## ${heading}\n`);
  const lines = after.split("\n## ")[0]?.split("\n") ?? [];
  return lines
    .filter((line) => line.startsWith("|") && !line.startsWith("|---"))
    .map((line) =>
      line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim()),
    );
}

/** Its body rows. */
const table = (markdown: string, heading: string) =>
  wholeTable(markdown, heading).slice(1);

/** Its body rows, each cell under the name of its column. */
function namedCells(markdown: string, heading: string) {
  const [head = [], ...body] = wholeTable(markdown, heading);
  return body.map((cells) =>
    Object.fromEntries(head.map((name, i) => [name, cells[i]])),
  );
}

const numbers = (cell: string) =>
  cell === "n/a"
    ? []
    : [...cell.matchAll(/\d+(\.\d+)?/g)].map((m) => Number(m[0]));
const spread = (value: SummaryRow["catchRate"]) =>
  value === null ? [] : [value.mean, value.min, value.max];
const one = (value: number | null) => (value === null ? [] : [value]);

function expectTablesEqualJson(report: Report) {
  const markdown = renderMarkdown(report);
  for (const [heading, cut] of [
    ["Summary", "all"],
    [
      `Summary at confidence ${report.confidenceFloor} and above`,
      "confidence-floor",
    ],
  ] as const) {
    const rows = report.summary.filter((r) => r.cut === cut);
    expect(rows.length).toBeGreaterThan(0);
    const cells = table(markdown, heading);
    expect(cells.length).toBe(rows.length);
    for (const [i, row] of rows.entries()) {
      const [name = "", model, ...rest] = cells[i] ?? [];
      expect(name.startsWith(row.reviewer)).toBeTrue();
      expect(model).toBe(row.model);
      expect(rest.map(numbers)).toEqual([
        spread(row.catchRate),
        spread(row.catchesAlone),
        one(row.findingsPerCleanCase),
        one(row.falseAlarmShare),
        one(row.costUsdPerCase),
        one(row.costPerCatch),
      ]);
    }
  }
}

describe("the public report", () => {
  test("has one summary row per publishable reviewer and model", () => {
    const report = built(both, "public");
    expect(
      table(renderMarkdown(report), "Summary").map((c) => [c[0], c[1]]),
    ).toEqual([
      ["alpha", "model-a"],
      ["alpha", "model-b"],
    ]);
  });

  test("is the same as if the other reviewer had never run", () => {
    const withOther = built(both, "public");
    const without = built(alone, "public");
    expect(renderMarkdown(withOther)).toBe(renderMarkdown(without));
    expect(JSON.stringify(withOther)).toBe(JSON.stringify(without));
  });

  test("holds nothing of the other reviewer", () => {
    // The fixture would show it: the private report does.
    expect(text(built(both, "private"))).toMatch(/zulu[\s\S]*777/);
    expect(text(built(both, "public"))).not.toMatch(/zulu|77\.7|7777|both/);
  });

  test("counts catches alone as with the other's records removed", () => {
    const row = (scores: typeof both, form: "public" | "private") =>
      built(scores, form).summary.find(
        (r) => r.reviewer === "alpha" && r.cut === "all",
      )?.catchesAlone;
    expect(row(both, "public")).toEqual(row(alone, "public"));
    expect(row(both, "public")?.mean).toBeGreaterThan(0);
    expect(row(both, "private")?.mean).toBeLessThan(
      row(both, "public")?.mean as number,
    );
  });

  test("keeps a combined row of publishable reviewers only", async () => {
    const scores = await scoresOf({
      groups: [
        { name: "open-only", members: ["alpha"] },
        { name: "mixed", members: ["alpha", "zulu"] },
      ],
    });
    const report = built(scores, "public");
    expect([...new Set(report.summary.map((r) => r.reviewer))]).toEqual([
      "alpha",
      "open-only",
    ]);
    expect(text(report)).not.toContain("mixed");
  });

  test("keeps the other's judge decisions out of the agreement", async () => {
    const { decisions } = await fixtureScores();
    const checkFile: CheckFile = {
      judge: both.judge,
      instructions: "",
      decisions: decisions.map((d) => ({ ...d, verdict: "agree" })),
    };
    const withOther = built(await scoresOf({ checkFile }), "public");
    const without = built(
      await scoresOf({ reviewers: [OPEN], groups: [], checkFile }),
      "public",
    );
    expect(text(withOther)).toBe(text(without));
    // The sample is drawn over every reviewer's decisions, so its size is not
    // the publishable reviewers' own: only that it was checked is said.
    expect(withOther.judgeCheck).toEqual({ checked: true });
    expect(renderMarkdown(withOther)).toContain("a person checked");
    expect(renderMarkdown(withOther)).not.toMatch(/agreed with/);
    expect(
      renderMarkdown(built(await scoresOf({ checkFile }), "private")),
    ).toMatch(/agreed with \d+ of \d+/);
  });

  test("is not built when no reviewer is publishable", async () => {
    const scores = await scoresOf({ reviewers: [HIDDEN] });
    expect(buildReport(scores, "public")).toBeNull();
    expect(buildReport(scores, "private")).not.toBeNull();
  });
});

describe("the private report", () => {
  const report = built(both, "private");
  const markdown = renderMarkdown(report);

  test("starts with the private line, which no public one has", () => {
    expect(markdown.split("\n")[0]).toBe(PRIVATE_LINE);
    expect(report.notice).toBe(PRIVATE_LINE);
    expect(text(built(both, "public"))).not.toContain(PRIVATE_LINE);
  });

  test("lists every reviewer and the combined row, per model", () => {
    expect(table(markdown, "Summary").map((c) => [c[0], c[1]])).toEqual(
      ["alpha", "zulu", "both (combined: alpha, zulu)"].flatMap((name) => [
        [name, "model-a"],
        [name, "model-b"],
      ]),
    );
  });

  test("opens with what was run", () => {
    const head = markdown.split("\n## Summary\n")[0] as string;
    for (const value of [
      both.set.id,
      both.set.hash,
      both.set.purpose,
      both.runId,
      both.runDate as string,
      both.judge.model,
      both.judge.promptHash,
      "zulu-judge",
      "alpha-version",
      "zulu-reported",
      "zulu-client",
      "unchecked",
    ])
      expect(head).toContain(value);
    expect(table(markdown, "Failed units").length).toBe(
      both.views[0]?.failedUnits.length as number,
    );
  });

  test("breaks scores down by category, area and case", () => {
    const breakdowns = table(markdown, "By category and area");
    expect(breakdowns.some((c) => c[2] === "category")).toBeTrue();
    expect(breakdowns.some((c) => c[2] === "area")).toBeTrue();
    const cases = table(markdown, "By case");
    const defect = both.views[0]?.cases.find((c) => c.kind === "defect")?.id;
    expect(cases[0]?.[0]).toBe(defect as string);
    expect(cases[0]?.[2]).toContain("zulu 2 of 3");
  });
});

describe("what every report says", () => {
  test("costs are estimates", () => {
    for (const form of ["public", "private"] as const)
      expect(renderMarkdown(built(both, form))).toContain(
        "Costs are the model client's estimates",
      );
  });

  test("the caution, for a proof-of-concept set only", async () => {
    const evidence = await scoresOf({ purpose: "evidence" });
    for (const form of ["public", "private"] as const) {
      expect(renderMarkdown(built(both, form))).toContain(CAUTION);
      expect(built(both, form).caution).toContain(CAUTION);
      expect(renderMarkdown(built(evidence, form))).not.toContain(CAUTION);
      expect(built(evidence, form).caution).toBeNull();
    }
  });

  test("that the set changed since the run, only when it did", () => {
    const changed = structuredClone(both);
    changed.set.runHash = "sha256:run";
    for (const form of ["public", "private"] as const) {
      expect(renderMarkdown(built(changed, form))).toContain(
        "- The set changed since the run, which had sha256:run: scored as it is now",
      );
      expect(renderMarkdown(built(both, form))).not.toContain(
        "The set changed",
      );
    }
  });

  test("where a reviewer had too few cases in its areas to judge", () => {
    const report = built(both, "private");
    expect(report.tooFewCases.map((r) => r.reviewer)).toEqual([
      "alpha",
      "zulu",
    ]);
    expect(report.tooFewCases[1]?.defectCases).toBe(0);
    expect(renderMarkdown(report)).toContain(
      `zulu claims zulu-area: 0 defect cases there, fewer than ${MIN_AREA_CASES}, too few to judge`,
    );
  });

  test("the same numbers in the tables as in the JSON", () => {
    expectTablesEqualJson(built(both, "public"));
    expectTablesEqualJson(built(both, "private"));
  });

  test("strings from a run do not break a table", () => {
    const scores = structuredClone(both);
    for (const view of scores.views) {
      for (const model of view.models) model.reported = ["a|b\nc <img> `d`"];
    }
    const markdown = renderMarkdown(built(scores, "private"));
    expect(markdown).toContain("a\\|b c \\<img\\> \\`d\\`");
    const lines = markdown.split("\n").filter((l) => l.startsWith("|"));
    for (const line of lines) expect(line.endsWith("|")).toBeTrue();
  });
});

const rate = (mean: number, min: number, max: number): Rate => ({
  mean,
  min,
  max,
  byRepetition: [min, max],
});

/** No two of its numbers are the same, so that no two can change places. */
const ROW: Row = {
  reviewer: "alpha",
  members: ["alpha"],
  combined: false,
  model: "model-a",
  cut: "all",
  slice: { by: "all", value: null },
  defectCases: 11,
  catchRate: rate(0.41, 0.31, 0.51),
  pointedRate: rate(0.62, 0.52, 0.72),
  consistency: [
    { caseId: "case-001", caughtIn: 2, of: 3 },
    { caseId: "case-002", caughtIn: 0, of: 3 },
  ],
  catchesAlone: { mean: 1.5, min: 1, max: 2, byRepetition: [] },
  unmatchedFindings: 12,
  clean: {
    cases: 13,
    answeredUnits: 14,
    findings: 15,
    findingsPerCase: 1.234567,
    falseAlarms: 16,
    falseAlarmShare: 0.27,
  },
  spend: {
    tokensPerCase: {
      inputTokens: 101,
      outputTokens: 102,
      cacheCreationInputTokens: 103,
      cacheReadInputTokens: 104,
    },
    costUsdPerCase: 0.17,
    wallTimeMsPerCase: 18_500,
    complete: true,
  },
  costPerCatch: 0.83,
  failedUnits: 19,
};

/** The private report of these rows alone. */
function reportOf(...rows: Row[]) {
  const scores = structuredClone(both);
  for (const view of scores.views) view.rows = rows;
  return built(scores, "private");
}

describe("the numbers of hand-written rows", () => {
  const floor: Row = {
    ...ROW,
    cut: "confidence-floor",
    catchRate: rate(0.21, 0.11, 0.35),
    consistency: [
      { caseId: "case-001", caughtIn: 1, of: 3 },
      { caseId: "case-002", caughtIn: 0, of: 3 },
    ],
  };
  const slice: Row["slice"] = { by: "category", value: "logic" };
  const markdown = renderMarkdown(
    reportOf(
      ROW,
      floor,
      { ...ROW, slice, clean: null },
      { ...floor, slice, clean: null, catchRate: rate(0.22, 0.12, 0.36) },
    ),
  );

  test("a summary row, in the JSON and the table", () => {
    expect(reportOf(ROW).summary).toEqual([
      {
        reviewer: "alpha",
        members: ["alpha"],
        combined: false,
        model: "model-a",
        cut: "all",
        catchRate: { mean: 0.41, min: 0.31, max: 0.51 },
        catchesAlone: { mean: 1.5, min: 1, max: 2 },
        findingsPerCleanCase: 1.235,
        falseAlarmShare: 0.27,
        costUsdPerCase: 0.17,
        costPerCatch: 0.83,
        spendComplete: true,
      },
    ]);
    expect(namedCells(markdown, "Summary")).toEqual([
      {
        Reviewer: "alpha",
        Model: "model-a",
        "Catch rate": "0.41 (0.31 to 0.51)",
        "Catches alone": "1.5 (1 to 2)",
        "Findings per clean case": "1.235",
        "False-alarm share": "0.27",
        "Cost per case (USD)": "0.17",
        "Cost per catch (USD)": "0.83",
      },
    ]);
    expect(
      table(
        markdown,
        `Summary at confidence ${both.confidenceFloor} and above`,
      ).map((c) => c.slice(0, 3)),
    ).toEqual([["alpha", "model-a", "0.21 (0.11 to 0.35)"]]);
  });

  test("a category row", () => {
    expect(namedCells(markdown, "By category and area")).toEqual([
      {
        Reviewer: "alpha",
        Model: "model-a",
        By: "category",
        Value: "logic",
        "Defect cases": "11",
        "Catch rate": "0.41 (0.31 to 0.51)",
        "Pointed at the right place": "0.62 (0.52 to 0.72)",
        "Catches alone": "1.5 (1 to 2)",
        "Catch rate at the floor": "0.22 (0.12 to 0.36)",
      },
    ]);
  });

  test("a token row", () => {
    expect(namedCells(markdown, "Tokens, time and findings")).toEqual([
      {
        Reviewer: "alpha",
        Model: "model-a",
        "Input tokens": "101",
        "Output tokens": "102",
        "Cache write tokens": "103",
        "Cache read tokens": "104",
        "Seconds per case": "18.5",
        "Unmatched findings": "12",
        "Findings on clean cases": "15",
        "False alarms": "16",
        "Failed units": "19",
      },
    ]);
  });

  test("only a cost that is not complete is marked as a lower bound", () => {
    const incomplete: Row = {
      ...ROW,
      model: "model-b",
      spend: { ...ROW.spend, complete: false },
    };
    const rows = namedCells(
      renderMarkdown(reportOf(ROW, incomplete)),
      "Summary",
    );
    expect(
      rows.map((r) => [r["Cost per case (USD)"], r["Cost per catch (USD)"]]),
    ).toEqual([
      ["0.17", "0.83"],
      ["0.17 (at least)", "0.83 (at least)"],
    ]);
  });

  test("five defect cases in its areas are enough to judge, four are not", () => {
    const inside = (reviewer: string, defectCases: number): Row => ({
      ...ROW,
      reviewer,
      members: [reviewer],
      slice: { by: "claimed-areas", value: "inside" },
      defectCases,
    });
    const report = reportOf(inside("alpha", 5), inside("zulu", 4));
    expect(report.tooFewCases).toEqual([
      { reviewer: "zulu", areas: ["zulu-area"], defectCases: 4 },
    ]);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("- zulu claims zulu-area: 4 defect cases there");
    expect(markdown).not.toContain("- alpha claims");
  });

  test("the floor rate of a category row is its own reviewer's, model's and slice's", () => {
    const keys = ["alpha", "zulu"].flatMap((reviewer) =>
      ["model-a", "model-b"].flatMap((model) =>
        (
          [
            ["category", "logic"],
            ["category", "shared"],
            ["area", "shared"],
          ] as const
        ).map(([by, value]) => ({ reviewer, model, slice: { by, value } })),
      ),
    );
    const rows = keys.map((key): Row => ({ ...ROW, ...key }));
    const floors = keys.map(
      (key, i): Row => ({
        ...floor,
        ...key,
        catchRate: rate((i + 1) / 100, 0, 1),
      }),
    );
    expect(
      namedCells(
        renderMarkdown(reportOf(...rows, ...floors)),
        "By category and area",
      ).map((c) => [
        c.Reviewer,
        c.Model,
        c.By,
        c.Value,
        c["Catch rate at the floor"],
      ]),
    ).toEqual([
      ["alpha", "model-a", "category", "logic", "0.01 (0 to 1)"],
      ["alpha", "model-a", "category", "shared", "0.02 (0 to 1)"],
      ["alpha", "model-a", "area", "shared", "0.03 (0 to 1)"],
      ["alpha", "model-b", "category", "logic", "0.04 (0 to 1)"],
      ["alpha", "model-b", "category", "shared", "0.05 (0 to 1)"],
      ["alpha", "model-b", "area", "shared", "0.06 (0 to 1)"],
      ["zulu", "model-a", "category", "logic", "0.07 (0 to 1)"],
      ["zulu", "model-a", "category", "shared", "0.08 (0 to 1)"],
      ["zulu", "model-a", "area", "shared", "0.09 (0 to 1)"],
      ["zulu", "model-b", "category", "logic", "0.1 (0 to 1)"],
      ["zulu", "model-b", "category", "shared", "0.11 (0 to 1)"],
      ["zulu", "model-b", "area", "shared", "0.12 (0 to 1)"],
    ]);
  });

  test("the case table, by case, model and cut, of single reviewers only", () => {
    const caught = (
      reviewer: string,
      model: string,
      cut: Row["cut"],
      [first, second]: [number, number],
    ): Row => ({
      ...ROW,
      reviewer,
      members: [reviewer],
      model,
      cut,
      consistency: [
        { caseId: "case-001", caughtIn: first, of: 9 },
        { caseId: "case-002", caughtIn: second, of: 9 },
      ],
    });
    const scores = structuredClone(both);
    for (const view of scores.views) {
      view.cases = [
        { id: "case-001", kind: "defect" },
        { id: "case-002", kind: "defect" },
        { id: "case-003", kind: "clean" },
      ];
      view.rows = [
        caught("alpha", "model-a", "all", [5, 6]),
        caught("alpha", "model-a", "confidence-floor", [1, 2]),
        caught("alpha", "model-b", "all", [7, 8]),
        caught("alpha", "model-b", "confidence-floor", [3, 0]),
        caught("zulu", "model-a", "all", [4, 0]),
        {
          ...caught("both", "model-a", "all", [9, 9]),
          members: ["alpha", "zulu"],
          combined: true,
        },
        {
          ...caught("alpha", "model-a", "all", [9, 9]),
          slice: { by: "category", value: "logic" },
        },
      ];
    }
    expect(
      wholeTable(renderMarkdown(built(scores, "private")), "By case"),
    ).toEqual([
      ["Case", "Model", "Caught by", "Caught at the floor by"],
      ["case-001", "model-a", "alpha 5 of 9, zulu 4 of 9", "alpha 1 of 9"],
      ["case-001", "model-b", "alpha 7 of 9", "alpha 3 of 9"],
      ["case-002", "model-a", "alpha 6 of 9", "alpha 2 of 9"],
      ["case-002", "model-b", "alpha 8 of 9", "none"],
    ]);
  });

  test("a combined row is named with its members in every table", () => {
    const combined: Row = {
      ...ROW,
      reviewer: "both",
      members: ["alpha", "zulu"],
      combined: true,
    };
    const markdown = renderMarkdown(
      reportOf(combined, {
        ...combined,
        slice: { by: "area", value: "security" },
      }),
    );
    for (const heading of [
      "Summary",
      "By category and area",
      "Tokens, time and findings",
    ])
      expect(table(markdown, heading).map((c) => c[0])).toEqual([
        "both (combined: alpha, zulu)",
      ]);
  });

  test("a number that is not known is n/a, and clean counts without clean cases are 0", () => {
    const unknown: Row = {
      ...ROW,
      catchRate: null,
      pointedRate: null,
      catchesAlone: null,
      clean: null,
      spend: {
        tokensPerCase: null,
        costUsdPerCase: null,
        wallTimeMsPerCase: null,
        complete: false,
      },
      costPerCatch: null,
    };
    const markdown = renderMarkdown(
      reportOf(unknown, {
        ...unknown,
        slice: { by: "category", value: "logic" },
      }),
    );
    const na = (count: number) => Array<string>(count).fill("n/a");
    expect(table(markdown, "Summary")).toEqual([
      ["alpha", "model-a", ...na(6)],
    ]);
    expect(table(markdown, "By category and area")).toEqual([
      ["alpha", "model-a", "category", "logic", "11", ...na(4)],
    ]);
    expect(table(markdown, "Tokens, time and findings")).toEqual([
      ["alpha", "model-a", ...na(5), "12", "0", "0", "19"],
    ]);
  });
});

describe("what was run, hand-written", () => {
  /** No two of its values are the same, so that no two can change places. */
  function handWritten() {
    const scores = structuredClone(both);
    scores.runId = "run-1";
    scores.runDate = "2027-01-02";
    scores.set = {
      id: "set-1",
      version: "set-version",
      purpose: "evidence",
      hash: "sha256:set",
      runHash: "sha256:set",
    };
    scores.judge = {
      version: "judge-version",
      model: "judge-model",
      promptHash: "sha256:judge",
      reportedModels: ["of-every-view"],
    };
    scores.confidenceFloor = 65;
    scores.lineWindow = 8;
    for (const view of scores.views) {
      view.judgeCheck = { checked: true, sample: 4, agreed: 3, rate: 0.75 };
      view.judgeReportedModels = ["judge-x", "judge-y"];
      view.repetitions = 6;
      view.cases = [
        { id: "case-001", kind: "defect" },
        { id: "case-002", kind: "clean" },
        { id: "case-003", kind: "defect" },
      ];
      view.reviewers = [
        {
          id: "alpha",
          type: "alpha-type",
          promptVersion: "alpha-version",
          areas: ["security", "tests"],
          publishable: true,
          promptLabels: ["label-1", "label-2"],
        },
        {
          id: "zulu",
          type: "zulu-type",
          promptVersion: "zulu-version",
          areas: [],
          publishable: false,
          promptLabels: [],
        },
      ];
      view.models = [
        { alias: "model-a", reported: ["exact-a1", "exact-a2"] },
        { alias: "model-b", reported: [] },
      ];
      view.toolVersions = {
        harness: ["harness-1"],
        plugin: ["plugin-1", "plugin-2"],
        client: [],
      };
      view.failedUnits = [
        {
          caseId: "case-003",
          reviewerId: "zulu",
          model: "model-b",
          repetition: 5,
        },
      ];
      view.rows = [
        // Neither of the first two has a say in whether alpha had enough cases.
        {
          ...ROW,
          slice: { by: "claimed-areas", value: "outside" },
          defectCases: 2,
        },
        { ...ROW, defectCases: 3 },
        {
          ...ROW,
          slice: { by: "claimed-areas", value: "inside" },
          defectCases: 1,
        },
      ];
    }
    return scores;
  }

  test("every line down to the summary", () => {
    const markdown = renderMarkdown(built(handWritten(), "private"));
    expect(markdown.split("\n## Summary\n")[0]?.split("\n")).toEqual([
      "private, not for publication",
      "",
      "# Review benchmark report",
      "",
      "Costs are the model client's estimates, not a bill. A cost marked `at least` is a lower bound.",
      "",
      "## What was run",
      "",
      "- Run: run-1, date 2027-01-02",
      "- Set: set-1, version set-version, purpose evidence",
      "- Set hash: sha256:set",
      "- Cases: 2 defect cases, 1 clean case",
      "- Repetitions: 6",
      "- Judge: judge-model, version judge-version, prompt sha256:judge, reported as judge-x, judge-y",
      "- Judge check: a person agreed with 3 of 4 sampled decisions (0.75)",
      "- Matching: same file, within 8 lines of a label",
      "- Harness versions: harness-1",
      "- Plugin versions: plugin-1, plugin-2",
      "- Client versions: none",
      "",
      "| Reviewer | Type | Claimed areas | Prompt version | Prompt labels |",
      "|---|---|---|---|---|",
      "| alpha | alpha-type | security, tests | alpha-version | label-1, label-2 |",
      "| zulu | zulu-type | none | zulu-version | none |",
      "",
      "| Model | Reported as |",
      "|---|---|",
      "| model-a | exact-a1, exact-a2 |",
      "| model-b | none |",
      "",
      "## Failed units",
      "",
      "| Case | Reviewer | Model | Repetition |",
      "|---|---|---|---|",
      "| case-003 | zulu | model-b | 5 |",
      "",
      "## Claimed areas",
      "",
      "- alpha claims security, tests: 1 defect case there, fewer than 5, too few to judge it on them.",
      "",
    ]);
    expect(markdown).toContain("\n## Summary at confidence 65 and above\n");
  });

  test("the same values in the JSON", () => {
    const scores = handWritten();
    const view = scores.views.find((v) => v.name === "all");
    if (!view) throw new Error("no view");
    const { summary, costNote, ...rest } = built(scores, "private");
    expect(summary.length).toBe(1);
    expect(costNote).toContain("estimates");
    expect(rest).toEqual({
      schemaVersion: 1,
      form: "private",
      notice: PRIVATE_LINE,
      caution: null,
      runId: "run-1",
      runDate: "2027-01-02",
      set: scores.set,
      judge: {
        version: "judge-version",
        model: "judge-model",
        promptHash: "sha256:judge",
        reportedModels: ["judge-x", "judge-y"],
      },
      judgeCheck: { checked: true, sample: 4, agreed: 3, rate: 0.75 },
      confidenceFloor: 65,
      lineWindow: 8,
      repetitions: 6,
      cases: view.cases,
      reviewers: view.reviewers,
      models: view.models,
      toolVersions: view.toolVersions,
      failedUnits: view.failedUnits,
      tooFewCases: [
        { reviewer: "alpha", areas: ["security", "tests"], defectCases: 1 },
      ],
      rows: view.rows,
    });
  });

  test("an unknown date, an unchecked judge, no failed unit and enough cases", () => {
    const scores = handWritten();
    scores.runDate = null;
    for (const view of scores.views) {
      view.judgeCheck = { checked: false };
      view.failedUnits = [];
      view.rows = [ROW];
    }
    const markdown = renderMarkdown(built(scores, "private"));
    expect(markdown).toContain("\n- Run: run-1, date unknown\n");
    expect(markdown).toContain("\n- Judge check: the judge is unchecked\n");
    expect(markdown).toContain("\n## Failed units\n\nNone.\n\n## Summary\n");
  });
});
