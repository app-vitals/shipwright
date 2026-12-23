/**
 * Parity: metrics' `laMidnightUtc` and mcp-server's `reportingMidnightUtc` both
 * turn a reporting-zone calendar date into its midnight instant. They must agree
 * everywhere, including around the spring-forward and fall-back DST changes.
 */

import { describe, expect, it } from "bun:test";
import { reportingMidnightUtc } from "../../mcp-server/src/tools/common-inputs.ts";
import { laMidnightUtc } from "./formatters.ts";

const DATES = [
  "2025-03-08",
  "2025-03-09",
  "2025-03-10",
  "2025-11-01",
  "2025-11-02",
  "2025-11-03",
  "2026-03-07",
  "2026-03-08",
  "2026-03-09",
  "2026-10-31",
  "2026-11-01",
  "2026-11-02",
  "2026-06-15",
  "2026-12-22",
];

describe("reporting-day midnight parity", () => {
  it.each(DATES)("laMidnightUtc and reportingMidnightUtc agree on %s", (d) => {
    expect(laMidnightUtc(d).toISOString()).toBe(reportingMidnightUtc(d));
  });

  it("resolves the DST boundary offsets", () => {
    expect(reportingMidnightUtc("2026-03-08")).toBe("2026-03-08T08:00:00.000Z");
    expect(reportingMidnightUtc("2026-03-09")).toBe("2026-03-09T07:00:00.000Z");
    expect(reportingMidnightUtc("2026-11-01")).toBe("2026-11-01T07:00:00.000Z");
    expect(reportingMidnightUtc("2026-11-02")).toBe("2026-11-02T08:00:00.000Z");
  });
});
