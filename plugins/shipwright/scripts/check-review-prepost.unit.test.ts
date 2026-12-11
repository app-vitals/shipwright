// Unit tests for check-review-prepost.ts — pure validator, injected responses.

import { describe, expect, it } from "bun:test";
import {
  reviewerResponseFile,
  validatePrePost,
  verifierResponseFile,
} from "./check-review-prepost";

const good = JSON.stringify({ summary: "ok", findings: [] });
const A = "shipwright:code-reviewer";
const B = "security:reviewer";
const roster = (a = "no findings", b = "1 finding") =>
  `Verdict: COMMENT\n\nReviewers:\n- ${A} (sonnet, ${a})\n- ${B} (opus, ${b})\n`;

describe("file naming", () => {
  it("sanitizes the subagent type", () => {
    expect(reviewerResponseFile(12, A)).toBe(
      "pr_12_reviewer_shipwright_code-reviewer.json",
    );
    expect(verifierResponseFile(12)).toBe("pr_12_verifier.json");
  });
});

describe("validatePrePost", () => {
  it("valid for a single reviewer with no roster", () => {
    expect(
      validatePrePost({
        reviewers: [A],
        responses: { [A]: good },
        body: "Verdict: APPROVE",
      }),
    ).toEqual({ valid: true });
  });

  it("invalid, naming the type, when a saved response is missing", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      responses: { [A]: good, [B]: null },
      body: roster(),
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain(B);
    expect(r.error).not.toContain(`${A} `);
  });

  it("invalid when a response is malformed or lacks findings array", () => {
    for (const bad of ["not json", "[]", '{"findings":"x"}', "{}"]) {
      const r = validatePrePost({
        reviewers: [A],
        responses: { [A]: bad },
        body: "Verdict: APPROVE",
      });
      expect(r.valid).toBe(false);
      expect(r.error).toContain(A);
    }
  });

  it("invalid with two reviewers and no Reviewers: block", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      responses: { [A]: good, [B]: good },
      body: "Verdict: COMMENT",
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain("Reviewers:");
  });

  it("invalid when the roster omits one reviewer", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      responses: { [A]: good, [B]: good },
      body: `Verdict: COMMENT\n\nReviewers:\n- ${A} (sonnet, no findings)\n`,
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain(B);
  });

  it("invalid when roster lines are joined onto one line", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      responses: { [A]: good, [B]: good },
      body: `Reviewers: - ${A} (sonnet, no findings) - ${B} (opus, 1 finding)`,
    });
    expect(r.valid).toBe(false);
  });

  it("valid with two reviewers and a full roster", () => {
    expect(
      validatePrePost({
        reviewers: [A, B],
        responses: { [A]: good, [B]: good },
        body: roster("2 findings"),
      }),
    ).toEqual({ valid: true });
  });

  it("never throws on odd input", () => {
    expect(
      validatePrePost({ reviewers: [], responses: {}, body: "" }).valid,
    ).toBe(false);
    expect(
      validatePrePost({
        reviewers: [A],
        responses: {},
        body: undefined as unknown as string,
      }).valid,
    ).toBe(false);
  });
});
