/**
 * task-store/src/review-pass.unit.test.ts
 *
 * Pure rules for a review pass write (quality-recording-2.1): how the pass key
 * is derived from the reviewed commit or the review cycle, and the
 * cross-field checks the request schema cannot express.
 */

import { describe, expect, it } from "bun:test";
import {
  type ReviewPassInput,
  reviewPassInputError,
  reviewPassKey,
} from "./review-pass.ts";

function input(overrides: Partial<ReviewPassInput> = {}): ReviewPassInput {
  return {
    commitSha: "abc123",
    verdict: "COMMENT",
    totalFindings: 1,
    outcomes: [
      {
        reviewerType: "shipwright:code-reviewer",
        model: "opus",
        returnedCount: 2,
        survivedCount: 1,
        postedCount: 1,
      },
    ],
    findings: [
      {
        reviewers: ["shipwright:code-reviewer"],
        verification: "verified",
        posted: true,
        file: "src/a.ts",
        line: 3,
        title: "Null check missing",
        commentId: "991",
      },
    ],
    ...overrides,
  };
}

describe("reviewPassKey", () => {
  it("keys a pass by its reviewed commit", () => {
    expect(reviewPassKey({ commitSha: "abc123" })).toBe("commit:abc123");
  });

  it("falls back to the review cycle when no commit is given", () => {
    expect(reviewPassKey({ reviewCycle: 2 })).toBe("cycle:2");
    expect(reviewPassKey({ commitSha: "", reviewCycle: 0 })).toBe("cycle:0");
  });

  it("prefers the commit when both are given", () => {
    expect(reviewPassKey({ commitSha: "abc123", reviewCycle: 4 })).toBe(
      "commit:abc123",
    );
  });

  it("is null when neither is given", () => {
    expect(reviewPassKey({})).toBeNull();
  });
});

describe("reviewPassInputError", () => {
  it("accepts a well-formed pass", () => {
    expect(reviewPassInputError(input())).toBeNull();
  });

  it("accepts a pass keyed only by review cycle", () => {
    expect(
      reviewPassInputError(input({ commitSha: undefined, reviewCycle: 1 })),
    ).toBeNull();
  });

  it("accepts a clean pass with no findings", () => {
    expect(
      reviewPassInputError(
        input({
          verdict: "APPROVE",
          totalFindings: 0,
          findings: [],
          outcomes: [
            {
              reviewerType: "shipwright:code-reviewer",
              model: "opus",
              returnedCount: 0,
              survivedCount: 0,
              postedCount: 0,
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  it("requires a commit or a review cycle", () => {
    expect(
      reviewPassInputError(
        input({ commitSha: undefined, reviewCycle: undefined }),
      ),
    ).toMatch(/commitSha or reviewCycle/);
  });

  it("requires at least one reviewer outcome", () => {
    expect(reviewPassInputError(input({ outcomes: [] }))).toMatch(
      /at least one/,
    );
  });

  it("rejects the same reviewer type twice in one pass", () => {
    const outcome = input().outcomes[0];
    expect(
      reviewPassInputError(input({ outcomes: [outcome, { ...outcome }] })),
    ).toMatch(/more than once/);
  });

  it("rejects a finding with no reviewers", () => {
    const finding = input().findings[0];
    expect(
      reviewPassInputError(
        input({ findings: [{ ...finding, reviewers: [] }] }),
      ),
    ).toMatch(/findings\[0\]\.reviewers/);
  });

  it("rejects a finding naming the same reviewer twice", () => {
    const finding = input().findings[0];
    expect(
      reviewPassInputError(
        input({
          findings: [{ ...finding, reviewers: ["a:b", "a:b"] }],
        }),
      ),
    ).toMatch(/findings\[0\]\.reviewers/);
  });
});
