/**
 * task-store/src/outcome-fields.unit.test.ts
 * Pure derivations: mainGreen, held, strictPerfect, coverageLinesDelta.
 */

import { describe, expect, it } from "bun:test";
import {
  coverageLinesDelta,
  deriveOutcomeFields,
  HELD_WINDOW_DAYS,
  held,
  mainGreen,
  type OutcomeFieldsInput,
  strictPerfect,
} from "./outcome-fields.ts";

const DAY = 24 * 60 * 60 * 1000;
const mergedAt = new Date("2026-01-01T00:00:00Z");
const atWindow = new Date(mergedAt.getTime() + HELD_WINDOW_DAYS * DAY);

describe("mainGreen", () => {
  it("maps baseRed to pass/miss/unknown", () => {
    expect(mainGreen(false)).toBe("pass");
    expect(mainGreen(true)).toBe("miss");
    expect(mainGreen(null)).toBe("unknown");
    expect(mainGreen(undefined)).toBe("unknown");
  });
});

describe("held", () => {
  const base = { mergedAt, linkedDefects: 0, mainGreen: "pass" as const };

  it("uses a 30 day window", () => {
    expect(HELD_WINDOW_DAYS).toBe(30);
  });

  it("is null just before the window elapses", () => {
    const now = new Date(atWindow.getTime() - 1);
    expect(held({ ...base, now })).toBeNull();
  });

  it("counts exactly 30 days as elapsed", () => {
    expect(held({ ...base, now: atWindow })).toBe(true);
  });

  it("is null for an unmerged PR", () => {
    expect(held({ ...base, mergedAt: null, now: atWindow })).toBeNull();
    expect(held({ ...base, mergedAt: undefined, now: atWindow })).toBeNull();
  });

  it("is true with zero defects and main not missed", () => {
    expect(held({ ...base, mainGreen: "unknown", now: atWindow })).toBe(true);
  });

  it("is false with linked defects", () => {
    expect(held({ ...base, linkedDefects: 2, now: atWindow })).toBe(false);
  });

  it("is false when main missed, even with unknown defects", () => {
    expect(held({ ...base, mainGreen: "miss", now: atWindow })).toBe(false);
    expect(
      held({ ...base, mainGreen: "miss", linkedDefects: null, now: atWindow }),
    ).toBe(false);
  });

  it("is null when defects are unknown and main did not miss", () => {
    expect(held({ ...base, linkedDefects: null, now: atWindow })).toBeNull();
    expect(
      held({ ...base, linkedDefects: undefined, now: atWindow }),
    ).toBeNull();
  });

  it("stays null inside the window even when main missed", () => {
    const now = new Date(mergedAt.getTime() + DAY);
    expect(held({ ...base, mainGreen: "miss", now })).toBeNull();
  });
});

describe("strictPerfect", () => {
  const good = {
    verdictOutcome: "perfect" as const,
    mainGreen: "pass" as const,
    held: true as boolean | null,
    frictionCounts: { ciFailures: 0, changeRequests: 0 } as {
      ciFailures: number | null;
      changeRequests: number | null;
    },
  };

  it("is true when everything is clean", () => {
    expect(strictPerfect(good)).toBe(true);
  });

  it("is false for missed and closed_without_merge", () => {
    expect(strictPerfect({ ...good, verdictOutcome: "missed" })).toBe(false);
    expect(
      strictPerfect({ ...good, verdictOutcome: "closed_without_merge" }),
    ).toBe(false);
  });

  it("is false when main missed or held is false", () => {
    expect(strictPerfect({ ...good, mainGreen: "miss" })).toBe(false);
    expect(strictPerfect({ ...good, held: false })).toBe(false);
  });

  it("is false when either friction count is positive", () => {
    expect(
      strictPerfect({
        ...good,
        frictionCounts: { ciFailures: 1, changeRequests: 0 },
      }),
    ).toBe(false);
    expect(
      strictPerfect({
        ...good,
        frictionCounts: { ciFailures: 0, changeRequests: 3 },
      }),
    ).toBe(false);
  });

  it("lets a known failure win over an unknown", () => {
    expect(
      strictPerfect({
        ...good,
        held: null,
        frictionCounts: { ciFailures: null, changeRequests: 1 },
      }),
    ).toBe(false);
    expect(strictPerfect({ ...good, mainGreen: "miss", held: null })).toBe(
      false,
    );
  });

  it("is null when something is unknown and nothing failed", () => {
    expect(strictPerfect({ ...good, held: null })).toBeNull();
    expect(strictPerfect({ ...good, mainGreen: "unknown" })).toBeNull();
    expect(
      strictPerfect({
        ...good,
        frictionCounts: { ciFailures: null, changeRequests: 0 },
      }),
    ).toBeNull();
    expect(
      strictPerfect({
        ...good,
        frictionCounts: { ciFailures: 0, changeRequests: null },
      }),
    ).toBeNull();
  });

  it("is null with no verdict", () => {
    expect(strictPerfect({ ...good, verdictOutcome: null })).toBeNull();
    expect(strictPerfect({ ...good, verdictOutcome: undefined })).toBeNull();
    expect(strictPerfect({ ...good, verdictOutcome: "blank" })).toBeNull();
  });
});

describe("coverageLinesDelta", () => {
  it("returns merge minus prior default-branch percent", () => {
    expect(coverageLinesDelta(85, 80)).toBe(5);
  });

  it("can be negative or zero", () => {
    expect(coverageLinesDelta(78, 80)).toBe(-2);
    expect(coverageLinesDelta(80, 80)).toBe(0);
  });

  it("is null when either side is missing", () => {
    expect(coverageLinesDelta(null, 80)).toBeNull();
    expect(coverageLinesDelta(85, null)).toBeNull();
    expect(coverageLinesDelta(undefined, undefined)).toBeNull();
  });
});

describe("deriveOutcomeFields", () => {
  const input: OutcomeFieldsInput = {
    verdictOutcome: "perfect",
    mergedAt,
    baseRed: false,
    linkedDefects: 0,
    frictionCounts: { ciFailures: 0, changeRequests: 0 },
    coverageAtMerge: 90,
    priorDefaultBranchCoverage: 88,
    now: atWindow,
  };

  it("composes all four fields", () => {
    expect(deriveOutcomeFields(input)).toEqual({
      mainGreen: "pass",
      held: true,
      strictPerfect: true,
      coverageLinesDelta: 2,
    });
  });

  it("leaves held and strictPerfect null inside the window", () => {
    const now = new Date(atWindow.getTime() - 1);
    expect(deriveOutcomeFields({ ...input, now })).toEqual({
      mainGreen: "pass",
      held: null,
      strictPerfect: null,
      coverageLinesDelta: 2,
    });
  });

  it("returns all null for a PR with no verdict", () => {
    const allNull = {
      mainGreen: null,
      held: null,
      strictPerfect: null,
      coverageLinesDelta: null,
    };
    for (const verdictOutcome of [null, undefined, "blank"] as const) {
      expect(deriveOutcomeFields({ ...input, verdictOutcome })).toEqual(
        allNull,
      );
    }
  });
});

describe("truth tables", () => {
  const defects = [0, 2, null] as const;
  const greens = ["pass", "miss", "unknown"] as const;

  it("held: full grid after the window", () => {
    for (const d of defects) {
      for (const g of greens) {
        const expected = g === "miss" ? false : d === null ? null : d === 0;
        expect(
          held({ mergedAt, linkedDefects: d, mainGreen: g, now: atWindow }),
        ).toBe(expected);
      }
    }
  });

  it("held: null for every combination one ms before the window", () => {
    const before = new Date(atWindow.getTime() - 1);
    for (const d of defects) {
      for (const g of greens) {
        expect(
          held({ mergedAt, linkedDefects: d, mainGreen: g, now: before }),
        ).toBeNull();
      }
    }
  });

  it("strictPerfect: full grid over outcome, green, held and friction", () => {
    const outcomes = ["perfect", "missed", "closed_without_merge"] as const;
    const heldVals = [true, false, null] as const;
    const counts = [0, 1, null] as const;
    for (const verdictOutcome of outcomes) {
      for (const g of greens) {
        for (const h of heldVals) {
          for (const ci of counts) {
            for (const cr of counts) {
              const fails =
                verdictOutcome !== "perfect" ||
                g === "miss" ||
                h === false ||
                ci === 1 ||
                cr === 1;
              const allKnownGood =
                g === "pass" && h === true && ci === 0 && cr === 0;
              const expected = fails ? false : allKnownGood ? true : null;
              expect(
                strictPerfect({
                  verdictOutcome,
                  mainGreen: g,
                  held: h,
                  frictionCounts: { ciFailures: ci, changeRequests: cr },
                }),
              ).toBe(expected);
            }
          }
        }
      }
    }
  });
});
