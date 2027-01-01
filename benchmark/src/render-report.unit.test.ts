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

/** The body rows of the table under a heading, as cells. */
function table(markdown: string, heading: string): string[][] {
  const [, after = ""] = markdown.split(`\n## ${heading}\n`);
  const lines = after.split("\n## ")[0]?.split("\n") ?? [];
  return lines
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim()),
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
