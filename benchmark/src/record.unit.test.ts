import { describe, expect, test } from "bun:test";
import { recordPath, type UnitRecord, writeRecord } from "./record.ts";

const KEY = {
  runId: "run-1",
  caseId: "case-001",
  reviewerId: "code-reviewer",
  model: "sonnet",
  repetition: 1,
};

describe("recordPath", () => {
  test("is one file per unit, below the run's own folder", () => {
    expect(recordPath("/results", KEY)).toBe(
      "/results/run-1/case-001_code-reviewer_sonnet_1.json",
    );
    const paths = [
      KEY,
      { ...KEY, runId: "run-2" },
      { ...KEY, caseId: "case-002" },
      { ...KEY, reviewerId: "baseline" },
      { ...KEY, model: "claude-example-0[1m]" },
      { ...KEY, repetition: 2 },
    ].map((key) => recordPath("/results", key));
    expect(new Set(paths).size).toBe(paths.length);
  });

  test("refuses a part that is no plain name, naming the part only", () => {
    for (const part of ["runId", "caseId", "reviewerId", "model"])
      for (const value of [
        "",
        ".",
        "..",
        "../up",
        "a/b",
        "a\\b",
        "a\0b",
        "a\n",
        "-a",
        "a_b",
        "x".repeat(101),
      ]) {
        const path = () => recordPath("/results", { ...KEY, [part]: value });
        expect(path).toThrow(`${part} cannot be part of a file name`);
      }
    for (const repetition of [0, -1, 1.5, Number.NaN])
      expect(() => recordPath("/results", { ...KEY, repetition })).toThrow(
        "repetition",
      );
  });
});

// What it does on disk is in record.integration.test.ts.
describe("writeRecord", () => {
  test("refuses a record with a bad key before it touches the disk", () => {
    const record = { ...KEY, runId: "../up" } as UnitRecord;
    expect(() => writeRecord("/nonexistent", record)).toThrow(
      "runId cannot be part of a file name",
    );
  });
});
