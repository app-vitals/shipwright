/**
 * agent/src/coding/pr-ci-results.unit.test.ts
 *
 * Unit tests for the CI-results pass constants and its pure rules: which
 * runs get their attempts read, and how a run becomes a stored result.
 */

import { describe, expect, test } from "bun:test";
import {
  buildCiResult,
  CI_MAX_PAGES,
  CI_RECENCY_WINDOW_MS,
  CI_SETTLE_WINDOW_MS,
  CI_TIME_CAP_MS,
  type GhWorkflowRun,
  latestRunPerWorkflow,
  needsAttemptRead,
} from "./pr-ci-results.ts";

function run(overrides: Partial<GhWorkflowRun> = {}): GhWorkflowRun {
  return {
    id: 1,
    name: "CI",
    status: "completed",
    conclusion: "success",
    run_attempt: 1,
    ...overrides,
  };
}

describe("CI-results pass constants", () => {
  test("settle window is 10 minutes, cap 60 minutes, recency 3 days, page cap positive", () => {
    expect(CI_SETTLE_WINDOW_MS).toBe(10 * 60 * 1000);
    expect(CI_TIME_CAP_MS).toBe(60 * 60 * 1000);
    expect(CI_RECENCY_WINDOW_MS).toBe(3 * 24 * 60 * 60 * 1000);
    expect(CI_MAX_PAGES).toBeGreaterThan(0);
    expect(CI_SETTLE_WINDOW_MS).toBeLessThan(CI_TIME_CAP_MS);
  });
});

describe("needsAttemptRead", () => {
  test("a first-attempt success is not read", () => {
    expect(needsAttemptRead(run())).toBe(false);
  });
  test("a non-success latest conclusion is read", () => {
    expect(needsAttemptRead(run({ conclusion: "failure" }))).toBe(true);
    expect(needsAttemptRead(run({ conclusion: "cancelled" }))).toBe(true);
    expect(needsAttemptRead(run({ conclusion: null, status: "queued" }))).toBe(
      true,
    );
  });
  test("a success with run_attempt above 1 is read", () => {
    expect(needsAttemptRead(run({ run_attempt: 2 }))).toBe(true);
  });
});

describe("latestRunPerWorkflow", () => {
  test("keeps the highest run id per workflow name", () => {
    const out = latestRunPerWorkflow([
      run({ id: 5, name: "CI" }),
      run({ id: 9, name: "CI" }),
      run({ id: 7, name: "Lint" }),
    ]);
    expect(out.map((r) => r.id).sort()).toEqual([7, 9]);
  });
});

describe("buildCiResult", () => {
  test("first-attempt success carries no attempt list", () => {
    expect(buildCiResult(run(), "abc", "pre_merge", [])).toEqual({
      commitSha: "abc",
      workflowName: "CI",
      phase: "pre_merge",
      firstConclusion: "success",
      finalConclusion: "success",
      attemptCount: 1,
    });
  });
  test("a pending run has a null final conclusion", () => {
    const r = buildCiResult(
      run({ status: "in_progress", conclusion: null }),
      "abc",
      "post_merge",
      [],
    );
    expect(r.finalConclusion).toBeNull();
    expect(r.firstConclusion).toBeNull();
  });
  test("read attempts become the ordered attempt list, ending in the latest", () => {
    const r = buildCiResult(run({ run_attempt: 2 }), "abc", "pre_merge", [
      "failure",
    ]);
    expect(r.attemptConclusions).toEqual(["failure", "success"]);
    expect(r.firstConclusion).toBe("failure");
    expect(r.finalConclusion).toBe("success");
    expect(r.attemptCount).toBe(2);
  });
});
