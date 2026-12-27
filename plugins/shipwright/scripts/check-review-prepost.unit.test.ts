// Unit tests for check-review-prepost.ts — pure roster validator.

import { describe, expect, it } from "bun:test";
import {
  bareType,
  normalizeReviewers,
  validatePrePost,
} from "./check-review-prepost";

const A = "shipwright:code-reviewer";
const B = "security:reviewer";
const roster = (a = "no findings", b = "1 finding") =>
  `Verdict: COMMENT\n\nReviewers:\n- ${A} (sonnet, ${a})\n- ${B} (opus, ${b})\n`;

describe("@model normalization", () => {
  it("strips a trailing @model suffix and whitespace", () => {
    expect(bareType(`${A}@opus`)).toBe(A);
    expect(bareType(` ${B} `)).toBe(B);
    expect(bareType(A)).toBe(A);
  });

  it("dedups bare types in configured order and drops empties", () => {
    expect(normalizeReviewers([`${B}@opus`, `${A}@sonnet`, B, "", "@opus"])).toEqual([B, A]);
  });
});

describe("validatePrePost", () => {
  it("valid for a single reviewer with no roster", () => {
    expect(
      validatePrePost({ reviewers: [A], body: "Verdict: APPROVE" }),
    ).toEqual({ valid: true });
  });

  it("invalid with two reviewers and no Reviewers: block", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      body: "Verdict: COMMENT",
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain("Reviewers:");
  });

  it("invalid, naming only the omitted reviewer, when the roster omits one", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      body: `Verdict: COMMENT\n\nReviewers:\n- ${A} (sonnet, no findings)\n`,
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain(B);
    expect(r.error).not.toContain(A);
  });

  it("invalid when roster lines are joined onto one line", () => {
    const r = validatePrePost({
      reviewers: [A, B],
      body: `Reviewers: - ${A} (sonnet, no findings) - ${B} (opus, 1 finding)`,
    });
    expect(r.valid).toBe(false);
  });

  it("valid with two reviewers and a full roster", () => {
    expect(
      validatePrePost({ reviewers: [A, B], body: roster("2 findings") }),
    ).toEqual({ valid: true });
  });

  it("strips @model suffixes: bare-type roster lines satisfy type@model entries", () => {
    expect(
      validatePrePost({
        reviewers: [`${A}@sonnet`, `${B}@opus`],
        body: roster(),
      }),
    ).toEqual({ valid: true });
    expect(
      validatePrePost({ reviewers: [`${A}@opus`], body: "Verdict: APPROVE" }),
    ).toEqual({ valid: true });
  });

  it("names the bare type when a type@model reviewer's roster line is missing", () => {
    const r = validatePrePost({
      reviewers: [`${A}@sonnet`, `${B}@opus`],
      body: `Verdict: COMMENT\n\nReviewers:\n- ${A} (sonnet, no findings)\n`,
    });
    expect(r.valid).toBe(false);
    expect(r.error).toContain(B);
    expect(r.error).not.toContain("@opus");
  });

  it("never throws on odd input", () => {
    expect(validatePrePost({ reviewers: [], body: "" }).valid).toBe(false);
    expect(
      validatePrePost({
        reviewers: [A, B],
        body: undefined as unknown as string,
      }).valid,
    ).toBe(false);
  });
});
