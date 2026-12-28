/**
 * task-store/src/review-pass-sibling-usage.unit.test.ts
 *
 * Payload validation for the optional sibling-usage fields on
 * POST /prs/:id/review-passes: per finding `advisory` and `siblingsRelied`,
 * per pass `siblingMode`, `siblingsOffered`, `privateScanStatus`,
 * `privateScanReason` and `privateScanDurationMs`, per reviewer
 * `siblingsOpened`. All are optional; each has a length or range bound.
 */

import { describe, expect, it } from "bun:test";
import { RecordReviewPassBodySchema } from "./openapi-schemas.ts";
import {
  MAX_SIBLING_REPO_LENGTH,
  MAX_SIBLING_REPOS,
  MAX_SIBLING_TEXT_LENGTH,
} from "./review-pass.ts";

function body(
  pass: Record<string, unknown> = {},
  outcome: Record<string, unknown> = {},
  finding: Record<string, unknown> = {},
) {
  return {
    commitSha: "abc123",
    verdict: "COMMENT",
    totalFindings: 1,
    outcomes: [
      {
        reviewerType: "shipwright:code-reviewer",
        returnedCount: 1,
        survivedCount: 1,
        postedCount: 1,
        ...outcome,
      },
    ],
    findings: [
      {
        reviewers: ["shipwright:code-reviewer"],
        verification: "verified",
        posted: true,
        title: "t",
        ...finding,
      },
    ],
    ...pass,
  };
}

const parse = (b: unknown) => RecordReviewPassBodySchema.safeParse(b);

describe("sibling usage fields on a review pass body", () => {
  it("accepts an old payload with none of the fields", () => {
    expect(parse(body()).success).toBe(true);
  });

  it("accepts every field when well formed", () => {
    const r = parse(
      body(
        {
          siblingMode: "available",
          siblingsOffered: ["org/a", "org/b"],
          privateScanStatus: "clean",
          privateScanReason: "no private names found",
          privateScanDurationMs: 1200,
        },
        { siblingsOpened: ["org/a"] },
        { advisory: true, siblingsRelied: ["org/a"] },
      ),
    );
    expect(r.success).toBe(true);
  });

  it("accepts null for the nullable scalar fields", () => {
    const r = parse(
      body({
        siblingMode: null,
        privateScanStatus: null,
        privateScanReason: null,
        privateScanDurationMs: null,
      }),
    );
    expect(r.success).toBe(true);
  });

  it.each([
    ["siblingMode empty", { siblingMode: "" }],
    [
      "siblingMode too long",
      { siblingMode: "x".repeat(MAX_SIBLING_TEXT_LENGTH + 1) },
    ],
    ["privateScanStatus empty", { privateScanStatus: "" }],
    [
      "privateScanReason too long",
      { privateScanReason: "x".repeat(MAX_SIBLING_TEXT_LENGTH + 1) },
    ],
    ["negative duration", { privateScanDurationMs: -1 }],
    ["fractional duration", { privateScanDurationMs: 1.5 }],
    ["duration over an hour", { privateScanDurationMs: 3_600_001 }],
    ["siblingsOffered not an array", { siblingsOffered: "org/a" }],
    ["siblingsOffered empty entry", { siblingsOffered: [""] }],
    [
      "siblingsOffered too many",
      {
        siblingsOffered: Array.from(
          { length: MAX_SIBLING_REPOS + 1 },
          (_, i) => `o/r${i}`,
        ),
      },
    ],
    [
      "siblingsOffered entry too long",
      { siblingsOffered: ["x".repeat(MAX_SIBLING_REPO_LENGTH + 1)] },
    ],
  ])("rejects pass field: %s", (_name, pass) => {
    expect(parse(body(pass)).success).toBe(false);
  });

  it("rejects bad siblingsOpened on an outcome", () => {
    expect(parse(body({}, { siblingsOpened: [""] })).success).toBe(false);
    expect(
      parse(
        body(
          {},
          {
            siblingsOpened: Array.from(
              { length: MAX_SIBLING_REPOS + 1 },
              (_, i) => `o/r${i}`,
            ),
          },
        ),
      ).success,
    ).toBe(false);
  });

  it("rejects bad advisory and siblingsRelied on a finding", () => {
    expect(parse(body({}, {}, { advisory: "yes" })).success).toBe(false);
    expect(parse(body({}, {}, { advisory: null })).success).toBe(false);
    expect(parse(body({}, {}, { siblingsRelied: [""] })).success).toBe(false);
    expect(
      parse(
        body(
          {},
          {},
          {
            siblingsRelied: ["x".repeat(MAX_SIBLING_REPO_LENGTH + 1)],
          },
        ),
      ).success,
    ).toBe(false);
  });
});
