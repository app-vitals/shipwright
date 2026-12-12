/**
 * task-store/src/ci-results.unit.test.ts
 * Pure rules for the CI results a PATCH /prs/:id write carries: input
 * validation and the stored shape (verdict, failed job names).
 */

import { describe, expect, it } from "bun:test";
import {
  type CiResultInput,
  ciResultsInputError,
  normalizeCiResult,
} from "./ci-results.ts";

const base: CiResultInput = {
  commitSha: "abc123",
  workflowName: "CI",
  phase: "post_merge",
  firstConclusion: "success",
  finalConclusion: "success",
  attemptCount: 1,
};

describe("ciResultsInputError", () => {
  it("accepts a minimal valid batch and an empty batch", () => {
    expect(ciResultsInputError([base])).toBeNull();
    expect(ciResultsInputError([])).toBeNull();
  });

  it("rejects a non-array", () => {
    expect(ciResultsInputError({})).toMatch(/array/);
  });

  it("rejects a missing commit or workflow name", () => {
    expect(ciResultsInputError([{ ...base, commitSha: "" }])).toMatch(
      /commitSha/,
    );
    expect(ciResultsInputError([{ ...base, workflowName: undefined }])).toMatch(
      /workflowName/,
    );
  });

  it("rejects an unknown phase or classification", () => {
    expect(ciResultsInputError([{ ...base, phase: "during" }])).toMatch(
      /phase/,
    );
    expect(ciResultsInputError([{ ...base, classification: "bad" }])).toMatch(
      /classification/,
    );
    expect(
      ciResultsInputError([{ ...base, classification: "infra-flake" }]),
    ).toBeNull();
  });

  it("rejects a bad attempt count", () => {
    expect(ciResultsInputError([{ ...base, attemptCount: 0 }])).toMatch(
      /attemptCount/,
    );
    expect(ciResultsInputError([{ ...base, attemptCount: 1.5 }])).toMatch(
      /attemptCount/,
    );
  });

  it("rejects a duplicate repo-commit-workflow key in one batch", () => {
    expect(ciResultsInputError([base, base])).toMatch(/duplicate/);
  });

  it("caps one batch at 200 results", () => {
    const batch = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...base, commitSha: `sha${i}` }));
    expect(ciResultsInputError(batch(200))).toBeNull();
    expect(ciResultsInputError(batch(201))).toMatch(/at most 200/);
  });

  it("rejects attemptConclusions that is not an array", () => {
    expect(
      ciResultsInputError([{ ...base, attemptConclusions: "failure" }]),
    ).toMatch(/attemptConclusions/);
  });

  it("rejects attemptConclusions with a non-string element", () => {
    expect(ciResultsInputError([{ ...base, attemptConclusions: [1] }])).toMatch(
      /attemptConclusions/,
    );
  });

  it("rejects non-string failed job names", () => {
    expect(ciResultsInputError([{ ...base, failedJobNames: [1] }])).toMatch(
      /failedJobNames/,
    );
  });
});

describe("normalizeCiResult", () => {
  it("has no verdict when the first attempt passed", () => {
    expect(normalizeCiResult(base).verdict).toBeNull();
  });

  it("is a flake when attempt 1 failed and the final attempt passed", () => {
    const r = normalizeCiResult({
      ...base,
      firstConclusion: "failure",
      finalConclusion: "success",
      attemptCount: 2,
    });
    expect(r.verdict).toBe("flake");
    expect(r.firstConclusion).toBe("failure");
    expect(r.finalConclusion).toBe("success");
  });

  it("is real when attempt 1 and the rerun failed", () => {
    expect(
      normalizeCiResult({
        ...base,
        firstConclusion: "failure",
        finalConclusion: "failure",
        attemptCount: 2,
      }).verdict,
    ).toBe("real");
  });

  it("is unknown when a failed run was never rerun", () => {
    expect(
      normalizeCiResult({
        ...base,
        firstConclusion: "failure",
        finalConclusion: "failure",
        attemptCount: 1,
      }).verdict,
    ).toBe("unknown");
  });

  it("uses the full attempt list when given", () => {
    expect(
      normalizeCiResult({
        ...base,
        firstConclusion: "failure",
        finalConclusion: "failure",
        attemptCount: 3,
        attemptConclusions: ["failure", "success", "failure"],
      }).verdict,
    ).toBe("flake");
  });

  it("stores a pending run with a null final conclusion", () => {
    const r = normalizeCiResult({
      ...base,
      firstConclusion: null,
      finalConclusion: null,
    });
    expect(r.finalConclusion).toBeNull();
    expect(r.verdict).toBeNull();
  });

  it("keeps failed job names only for a failed final conclusion", () => {
    const failed = normalizeCiResult({
      ...base,
      firstConclusion: "failure",
      finalConclusion: "failure",
      failedJobNames: ["lint"],
    });
    expect(failed.failedJobNames).toEqual(["lint"]);
    const passed = normalizeCiResult({ ...base, failedJobNames: ["lint"] });
    expect(passed.failedJobNames).toBeNull();
    const unread = normalizeCiResult({
      ...base,
      firstConclusion: "failure",
      finalConclusion: "failure",
    });
    expect(unread.failedJobNames).toBeNull();
  });

  it("defaults classification to null", () => {
    expect(normalizeCiResult(base).classification).toBeNull();
  });
});
