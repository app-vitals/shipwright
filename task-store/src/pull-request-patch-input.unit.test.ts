/**
 * task-store/src/pull-request-patch-input.unit.test.ts
 * parsePrPatchInput: the PATCH /prs/:id field validation
 * and normalization owned by PullRequestService.
 */

import { describe, expect, it } from "bun:test";
import { BadRequestError } from "./errors.ts";
import {
  PR_PATCH_ALLOWED_FIELDS,
  parsePrPatchInput,
} from "./pull-request-service.ts";

function badRequest(body: Record<string, unknown>): string {
  try {
    parsePrPatchInput(body);
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestError);
    return (e as Error).message;
  }
  throw new Error("expected BadRequestError");
}

describe("parsePrPatchInput", () => {
  it("keeps allowlisted fields and silently drops the rest", () => {
    expect(
      parsePrPatchInput({ staged: true, commitSha: "abc", claimedBy: "x" }),
    ).toEqual({ staged: true, commitSha: "abc" });
    expect(PR_PATCH_ALLOWED_FIELDS).not.toContain("claimedBy");
  });

  it("rejects an empty or all-unknown body", () => {
    expect(badRequest({})).toBe("no updatable fields provided");
    expect(badRequest({ claimedBy: "x" })).toBe("no updatable fields provided");
  });

  it("moves reasonCode to blockedReasonCode (trimmed, blank clears)", () => {
    expect(parsePrPatchInput({ blocked: true, reasonCode: " r1 " })).toEqual({
      blocked: true,
      blockedReasonCode: "r1",
    });
    expect(parsePrPatchInput({ reasonCode: "" })).toEqual({
      blockedReasonCode: null,
    });
    expect(badRequest({ reasonCode: 5 })).toBe(
      "reasonCode must be a string or null",
    );
  });

  it("validates blockedHeadSha as string or null", () => {
    expect(parsePrPatchInput({ blockedHeadSha: null })).toEqual({
      blockedHeadSha: null,
    });
    expect(badRequest({ blockedHeadSha: 1 })).toBe(
      "blockedHeadSha must be a string or null",
    );
  });

  it("validates commit counts and drops null", () => {
    expect(
      parsePrPatchInput({ commitsAtOpen: 0, commitsAtMerge: 3, staged: true }),
    ).toEqual({ commitsAtOpen: 0, commitsAtMerge: 3, staged: true });
    expect(parsePrPatchInput({ commitsAtOpen: null, staged: false })).toEqual({
      staged: false,
    });
    expect(badRequest({ commitsAtOpen: -1 })).toBe(
      "commitsAtOpen must be a non-negative integer",
    );
    expect(badRequest({ commitsAtMerge: 1.5 })).toBe(
      "commitsAtMerge must be a non-negative integer",
    );
    expect(badRequest({ commitsAtMerge: "2" })).toBe(
      "commitsAtMerge must be a non-negative integer",
    );
  });

  it("requires human-friction fields all together, dropping nulls", () => {
    const full = {
      humanReviewComments: 1,
      humanChangeRequests: 0,
      approvalsDismissed: 2,
      humanFrictionRecordedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(parsePrPatchInput({ ...full })).toEqual(full);
    expect(
      parsePrPatchInput({
        humanReviewComments: null,
        humanChangeRequests: null,
        approvalsDismissed: null,
        humanFrictionRecordedAt: null,
        staged: true,
      }),
    ).toEqual({ staged: true });
    expect(badRequest({ humanReviewComments: 1 })).toBeTruthy();
  });

  it("validates ciResults and carries ciFinalize", () => {
    expect(badRequest({ ciResults: "nope" })).toBeTruthy();
    const out = parsePrPatchInput({
      ciResults: [
        {
          commitSha: "abc",
          workflowName: "CI",
          phase: "pre_merge",
          firstConclusion: "success",
          finalConclusion: "success",
          attemptCount: 1,
        },
      ],
      ciFinalize: true,
    });
    expect(out.ciFinalize).toBe(true);
    expect(out.ciResults).toHaveLength(1);
  });

  it("rejects an invalid phase, allows valid and null", () => {
    expect(badRequest({ phase: "deploy" })).toBe(
      "invalid phase: 'deploy' (expected one of review, patch, merge or null)",
    );
    expect(parsePrPatchInput({ phase: "patch" })).toEqual({ phase: "patch" });
    expect(parsePrPatchInput({ phase: null })).toEqual({ phase: null });
  });
});
