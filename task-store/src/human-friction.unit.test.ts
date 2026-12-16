/**
 * task-store/src/human-friction.unit.test.ts
 *
 * Pure validation of the human-friction fields (quality recording 6.3): the
 * three counts and the recorded-at time are accepted together or not at all.
 */

import { describe, expect, it } from "bun:test";
import { humanFrictionInputError } from "./human-friction.ts";

const full = {
  humanReviewComments: 4,
  humanChangeRequests: 1,
  approvalsDismissed: 0,
  humanFrictionRecordedAt: "2026-12-12T10:00:00.000Z",
};

describe("humanFrictionInputError", () => {
  it("accepts none of the fields (and treats nulls as absent)", () => {
    expect(humanFrictionInputError({})).toBeNull();
    expect(
      humanFrictionInputError({
        humanReviewComments: null,
        humanChangeRequests: null,
        approvalsDismissed: null,
        humanFrictionRecordedAt: null,
      }),
    ).toBeNull();
  });

  it("accepts all four, including explicit zero counts", () => {
    expect(humanFrictionInputError(full)).toBeNull();
  });

  it("rejects each partial combination naming the missing fields", () => {
    for (const key of Object.keys(full)) {
      const partial = { [key]: (full as Record<string, unknown>)[key] };
      const error = humanFrictionInputError(partial);
      expect(error).toContain("together");
      for (const other of Object.keys(full).filter((k) => k !== key)) {
        expect(error).toContain(other);
      }
    }
    const { humanFrictionRecordedAt: _t, ...countsOnly } = full;
    expect(humanFrictionInputError(countsOnly)).toContain(
      "humanFrictionRecordedAt",
    );
  });

  it("rejects negative, fractional and non-numeric counts", () => {
    for (const bad of [-1, 1.5, "3", true]) {
      expect(
        humanFrictionInputError({ ...full, humanReviewComments: bad }),
      ).toContain("humanReviewComments must be a non-negative integer");
    }
  });

  it("rejects a recorded-at time that is not an ISO timestamp", () => {
    for (const bad of ["yesterday", 123, ""]) {
      expect(
        humanFrictionInputError({ ...full, humanFrictionRecordedAt: bad }),
      ).toContain("humanFrictionRecordedAt must be an ISO 8601 timestamp");
    }
  });
});
