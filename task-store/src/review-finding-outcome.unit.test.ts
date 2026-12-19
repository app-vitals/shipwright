/**
 * task-store/src/review-finding-outcome.unit.test.ts
 * Pure derivation of a review finding's outcome from its ledger entries.
 */
import { describe, expect, it } from "bun:test";
import { deriveFindingOutcome } from "./review-finding-outcome.ts";

const base = { posted: true, threadId: "T1", prState: "open" } as const;
const entry = (
  disposition: "resolved" | "superseded" | "rejected",
  at: string,
) => ({ disposition, at });

describe("deriveFindingOutcome", () => {
  it("is 'not posted' when the finding was not posted, whatever else is known", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        posted: false,
        prState: "merged",
        entries: [entry("resolved", "2026-12-01T00:00:00Z")],
      }),
    ).toBe("not posted");
  });

  it("is 'unknown' for a posted finding with no thread id", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        threadId: null,
        prState: "merged",
        entries: [],
      }),
    ).toBe("unknown");
  });

  it("reads 'fixed' for a resolved entry", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        entries: [entry("resolved", "2026-12-01T00:00:00Z")],
      }),
    ).toBe("fixed");
  });

  it("reads 'rejected' for a rejected entry", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        entries: [entry("rejected", "2026-12-01T00:00:00Z")],
      }),
    ).toBe("rejected");
  });

  it("the latest entry decides", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        entries: [
          entry("rejected", "2026-12-02T00:00:00Z"),
          entry("resolved", "2026-12-01T00:00:00Z"),
        ],
      }),
    ).toBe("rejected");
    expect(
      deriveFindingOutcome({
        ...base,
        entries: [
          entry("rejected", "2026-12-01T00:00:00Z"),
          entry("resolved", "2026-12-02T00:00:00Z"),
        ],
      }),
    ).toBe("fixed");
  });

  it("ignores superseded entries", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        prState: "merged",
        entries: [entry("superseded", "2026-12-01T00:00:00Z")],
      }),
    ).toBe("open at merge");
  });

  it("reads 'open at merge' for a merged PR with no entry", () => {
    expect(
      deriveFindingOutcome({ ...base, prState: "merged", entries: [] }),
    ).toBe("open at merge");
  });

  it("a ledger entry wins over the merged state", () => {
    expect(
      deriveFindingOutcome({
        ...base,
        prState: "merged",
        entries: [entry("resolved", "2026-12-01T00:00:00Z")],
      }),
    ).toBe("fixed");
  });

  it("is 'unknown' for an unmerged PR with no entry", () => {
    expect(deriveFindingOutcome({ ...base, entries: [] })).toBe("unknown");
    expect(
      deriveFindingOutcome({ ...base, prState: "closed", entries: [] }),
    ).toBe("unknown");
  });
});
