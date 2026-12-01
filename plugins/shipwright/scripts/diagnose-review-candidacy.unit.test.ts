// Unit tests for diagnose-review-candidacy.ts — argv parsing, fetch
// orchestration, and output formatting for the RCO-1.4 on-demand candidacy
// diagnostic script.
//
// No real network calls: fetchPrInfo/queryPrRecord/queryTaskStatus/
// isBundleComplete/fetchPrReviews are all injected fakes, per this repo's
// test isolation convention (no mock.module(), no global.fetch overrides).

import { describe, expect, test } from "bun:test";
import type {
  ghJson,
  LinkedTaskInfo,
} from "../../../agent/src/coding/check-helpers.ts";
import type { PrReviewData } from "../../../agent/src/coding/check-patch.ts";
import type {
  PrInfo,
  PrRecord,
} from "../../../agent/src/coding/check-review.ts";
import {
  type DiagnoseDeps,
  diagnoseReviewCandidacy,
  fetchPrInfoViaGh,
  formatTraceOutput,
  parseTargetArg,
} from "./diagnose-review-candidacy.ts";

// ─── Fixture helpers ────────────────────────────────────────────────────────

function makePr(overrides: Partial<PrInfo> = {}): PrInfo {
  return {
    number: 66,
    title: "Add feature X",
    author: { login: "danmcaulay" },
    headRefName: "feat/x",
    headRefOid: "abc123def456",
    repo: "example-org/example-agency",
    isDraft: false,
    createdAt: "2026-05-01T00:00:00.000Z",
    ...overrides,
  };
}

async function defaultFetchPrReviews(): Promise<PrReviewData> {
  return {
    headRefOid: "abc123def456",
    reviews: { nodes: [] },
    reviewThreads: { nodes: [] },
    comments: { nodes: [] },
  };
}

function makeDeps(overrides: Partial<DiagnoseDeps> = {}): DiagnoseDeps {
  return {
    fetchPrInfo: async () => makePr(),
    queryPrRecord: async () => null,
    queryTaskStatus: async () => null,
    isBundleComplete: async () => true,
    fetchPrReviews: defaultFetchPrReviews,
    ...overrides,
  };
}

// ─── parseTargetArg ─────────────────────────────────────────────────────────

describe("parseTargetArg", () => {
  test("parses a well-formed org/repo#pr argument", () => {
    expect(parseTargetArg("example-org/example-agency#66")).toEqual({
      org: "example-org",
      repo: "example-agency",
      prNumber: 66,
    });
  });

  test("throws a clear error when the '#' separator is missing", () => {
    expect(() => parseTargetArg("example-org/example-agency66")).toThrow();
  });

  test("throws a clear error when the org/repo has no slash", () => {
    expect(() => parseTargetArg("example-agency#66")).toThrow();
  });

  test("throws a clear error when the PR number is not numeric", () => {
    expect(() => parseTargetArg("example-org/example-agency#abc")).toThrow();
  });

  test("throws a clear error on an empty string", () => {
    expect(() => parseTargetArg("")).toThrow();
  });
});

// ─── fetchPrInfoViaGh ───────────────────────────────────────────────────────

describe("fetchPrInfoViaGh", () => {
  test("stamps repo onto the PR from org/repo, since `gh pr view` doesn't return one", async () => {
    // Fake `gh pr view` output deliberately omits `repo` — this is what the
    // real gh CLI returns for the requested --json field list, which does
    // not include `repo`. Regression test for the bug where fetchPrInfo
    // never set pr.repo, so formatTraceOutput's header always printed
    // "unknown#{n}" instead of "org/repo#{n}".
    const fakeGhJson: typeof ghJson = async <T>() =>
      ({
        number: 66,
        title: "Add feature X",
        author: { login: "danmcaulay" },
        headRefName: "feat/x",
        headRefOid: "abc123def456",
        isDraft: false,
        createdAt: "2026-05-01T00:00:00.000Z",
        // Note: no `repo` field — matches real `gh pr view --json ...` output.
      }) as unknown as T;

    const pr = await fetchPrInfoViaGh(
      fakeGhJson,
      "example-org",
      "example-agency",
      66,
    );

    expect(pr.repo).toBe("example-org/example-agency");
    expect(pr.number).toBe(66);
  });
});

// ─── diagnoseReviewCandidacy ────────────────────────────────────────────────

describe("diagnoseReviewCandidacy", () => {
  const target = { org: "example-org", repo: "example-agency", prNumber: 66 };

  test("eligible PR: no exclusion applies", async () => {
    const deps = makeDeps({
      fetchPrInfo: async () => makePr({ headRefOid: "sha111" }),
      queryPrRecord: async () => null,
    });
    const result = await diagnoseReviewCandidacy(target, deps);
    expect(result.trace).toEqual({ check: "eligible" });
    expect(result.pr.number).toBe(66);
  });

  test("excluded: claimed by another agent", async () => {
    const record: PrRecord = {
      commitSha: null,
      reviewState: "pending",
      claimedBy: "agent-other",
    };
    const deps = makeDeps({
      fetchPrInfo: async () => makePr({ headRefOid: "sha111" }),
      queryPrRecord: async () => record,
    });
    const result = await diagnoseReviewCandidacy(target, deps);
    expect(result.trace).toEqual({
      check: "claimed",
      claimedBy: "agent-other",
    });
  });

  test("excluded: already-reviewed-terminal", async () => {
    const record: PrRecord = {
      commitSha: "sha111",
      reviewedCommitSha: "sha111",
      reviewState: "posted",
    };
    const deps = makeDeps({
      fetchPrInfo: async () => makePr({ headRefOid: "sha111" }),
      queryPrRecord: async () => record,
    });
    const result = await diagnoseReviewCandidacy(target, deps);
    expect(result.trace).toEqual({
      check: "already-reviewed-terminal",
      reviewedCommitSha: "sha111",
      headRefOid: "sha111",
      reviewState: "posted",
    });
  });

  test("excluded: task-blocked via linked task hitl:true", async () => {
    const linkedTask: LinkedTaskInfo = { status: "pr_open", hitl: true };
    const deps = makeDeps({
      fetchPrInfo: async () => makePr({ headRefOid: "sha111" }),
      queryTaskStatus: async () => linkedTask,
    });
    const result = await diagnoseReviewCandidacy(target, deps);
    expect(result.trace).toEqual({
      check: "task-blocked",
      hitl: true,
      taskStatus: "pr_open",
      taskIds: [],
      skipReason: "task-blocked",
    });
  });

  test("excluded: already-reviewed-live via live GitHub review data", async () => {
    const deps = makeDeps({
      fetchPrInfo: async () => makePr({ headRefOid: "sha111" }),
      fetchPrReviews: async () => ({
        headRefOid: "sha111",
        reviews: {
          nodes: [
            {
              author: { login: "some-reviewer" },
              state: "APPROVED",
              submittedAt: "2026-07-15T10:00:00.000Z",
              commit: { oid: "sha111" },
              body: "LGTM",
            },
          ],
        },
        reviewThreads: { nodes: [] },
        comments: { nodes: [] },
      }),
    });
    const result = await diagnoseReviewCandidacy(target, deps);
    expect(result.trace).toEqual({
      check: "already-reviewed-live",
      classifiedState: "approved",
      hasFreshAuthorReply: false,
    });
  });

  test("uses fetchPrInfo with the parsed org/repo/prNumber", async () => {
    const calls: Array<[string, string, number]> = [];
    const deps = makeDeps({
      fetchPrInfo: async (org, repo, prNumber) => {
        calls.push([org, repo, prNumber]);
        return makePr({ headRefOid: "sha111" });
      },
    });
    await diagnoseReviewCandidacy(target, deps);
    expect(calls).toEqual([["example-org", "example-agency", 66]]);
  });
});

// ─── formatTraceOutput ──────────────────────────────────────────────────────

describe("formatTraceOutput", () => {
  test("formats an eligible trace", () => {
    const pr = makePr();
    const output = formatTraceOutput(pr, { check: "eligible" });
    expect(output).toContain("example-org/example-agency#66");
    expect(output).toContain("ELIGIBLE");
  });

  test("formats a claimed trace with the claimedBy field", () => {
    const pr = makePr();
    const output = formatTraceOutput(pr, {
      check: "claimed",
      claimedBy: "agent-other",
    });
    expect(output).toContain("claimed");
    expect(output).toContain("agent-other");
  });

  test("formats an already-reviewed-terminal trace with field values", () => {
    const pr = makePr();
    const output = formatTraceOutput(pr, {
      check: "already-reviewed-terminal",
      reviewedCommitSha: "sha111",
      headRefOid: "sha111",
      reviewState: "posted",
    });
    expect(output).toContain("already-reviewed-terminal");
    expect(output).toContain("sha111");
    expect(output).toContain("posted");
  });

  test("eligible and excluded outputs are distinguishable", () => {
    const pr = makePr();
    const eligible = formatTraceOutput(pr, { check: "eligible" });
    const excluded = formatTraceOutput(pr, {
      check: "task-blocked",
      hitl: true,
      taskStatus: "pr_open",
      taskIds: [],
      skipReason: "task-blocked",
    });
    expect(eligible).not.toEqual(excluded);
    expect(eligible).toContain("ELIGIBLE");
    expect(excluded).not.toContain("ELIGIBLE");
  });
});
