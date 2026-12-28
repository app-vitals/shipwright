/**
 * Parity: the task store's SQL verdict anchor filter (`verdictAnchorWhere`) and
 * metrics' `qualityPrAnchor` must place the same PRs in the same range. Metrics
 * no longer re-checks the range, so this is the guard that keeps them aligned.
 * The where-clause is evaluated in memory over the fixtures.
 */

import { describe, expect, it } from "bun:test";
import { qualityPrAnchor } from "../../metrics/src/lib/perfect-pr.ts";
import { verdictAnchorWhere } from "./pull-request-service.ts";

type Row = {
  id: string;
  verdictOutcome:
    | "perfect"
    | "missed"
    | "blank"
    | "closed_without_merge"
    | null;
  mergedAt: string | null;
  verdictEvaluatedAt: string | null;
};
type Cond = Record<string, unknown>;

function matchField(value: string | null, cond: unknown): boolean {
  if (typeof cond === "string") return value === cond;
  const c = cond as {
    in?: string[];
    gte?: string;
    lte?: string;
    equals?: string;
  };
  if (c.in) return value !== null && c.in.includes(value);
  if (value === null) return false;
  if (c.equals !== undefined) return value === c.equals;
  return (
    (c.gte === undefined || value >= c.gte) &&
    (c.lte === undefined || value <= c.lte)
  );
}

function matches(row: Row, where: Cond): boolean {
  return Object.entries(where).every(([key, cond]) =>
    key === "OR"
      ? (cond as Cond[]).some((w) => matches(row, w))
      : matchField((row as Record<string, string | null>)[key] ?? null, cond),
  );
}

const rows: Row[] = [
  {
    id: "merged-in",
    verdictOutcome: "perfect",
    mergedAt: "2026-06-10T12:00:00.000Z",
    verdictEvaluatedAt: "2026-06-20T00:00:00.000Z",
  },
  {
    id: "merged-second-precision",
    verdictOutcome: "missed",
    mergedAt: "2026-06-30T00:00:00Z",
    verdictEvaluatedAt: null,
  },
  {
    id: "merged-blank",
    verdictOutcome: "blank",
    mergedAt: "2026-06-05T00:00:00.000Z",
    verdictEvaluatedAt: null,
  },
  {
    id: "merged-before",
    verdictOutcome: "perfect",
    mergedAt: "2026-05-01T00:00:00.000Z",
    verdictEvaluatedAt: null,
  },
  {
    id: "merged-after",
    verdictOutcome: "perfect",
    mergedAt: "2026-07-02T00:00:00.000Z",
    verdictEvaluatedAt: null,
  },
  {
    id: "closed-in",
    verdictOutcome: "closed_without_merge",
    mergedAt: null,
    verdictEvaluatedAt: "2026-06-17T00:00:00.000Z",
  },
  {
    id: "closed-out",
    verdictOutcome: "closed_without_merge",
    mergedAt: null,
    verdictEvaluatedAt: "2026-08-01T00:00:00.000Z",
  },
  {
    id: "closed-no-eval",
    verdictOutcome: "closed_without_merge",
    mergedAt: null,
    verdictEvaluatedAt: null,
  },
  {
    id: "no-verdict",
    verdictOutcome: null,
    mergedAt: "2026-06-10T00:00:00.000Z",
    verdictEvaluatedAt: null,
  },
  {
    id: "merged-no-time",
    verdictOutcome: "perfect",
    mergedAt: null,
    verdictEvaluatedAt: null,
  },
];

const FROM = "2026-06-01T00:00:00.000Z";
const TO = "2026-06-30T00:00:00.000Z";

function metricsIds(from: string, to: string): string[] {
  return rows
    .filter((r) => {
      const a = qualityPrAnchor(r);
      return (
        a !== null &&
        Date.parse(a) >= Date.parse(from) &&
        Date.parse(a) <= Date.parse(to)
      );
    })
    .map((r) => r.id);
}

describe("verdict anchor parity (task-store SQL vs metrics qualityPrAnchor)", () => {
  it("selects the same merged, closed-without-merge and no-verdict rows", () => {
    const sql = rows
      .filter((r) => matches(r, verdictAnchorWhere(FROM, TO) as Cond))
      .map((r) => r.id);
    expect(sql).toEqual(metricsIds(FROM, TO));
    expect(sql).toEqual([
      "merged-in",
      "merged-second-precision",
      "merged-blank",
      "closed-in",
    ]);
  });

  it("agrees on an open-ended range", () => {
    const sql = rows
      .filter((r) => matches(r, verdictAnchorWhere(FROM, undefined) as Cond))
      .map((r) => r.id);
    expect(sql).toEqual(metricsIds(FROM, "9999-01-01T00:00:00.000Z"));
  });
});
