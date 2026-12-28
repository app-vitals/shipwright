/**
 * task-store/src/review-pass-sibling-usage-read-service.unit.test.ts
 *
 * Query parsing for GET /review-passes/sibling-usage: filters are validated,
 * bad input is a 400, and the page size is clamped.
 */

import { describe, expect, it } from "bun:test";
import { BadRequestError } from "./errors.ts";
import {
  clampSiblingUsageLimit,
  parseSiblingUsageQuery,
} from "./review-pass-sibling-usage-read-service.ts";

describe("parseSiblingUsageQuery", () => {
  it("returns an empty filter for no params", () => {
    expect(parseSiblingUsageQuery({})).toEqual({
      repo: undefined,
      since: undefined,
      until: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });

  it("passes filters through and treats empty strings as unset", () => {
    expect(
      parseSiblingUsageQuery({
        repo: "org/a",
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-08T00:00:00.000Z",
        limit: "25",
        cursor: "abc",
      }),
    ).toEqual({
      repo: "org/a",
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
      limit: 25,
      cursor: "abc",
    });
    expect(parseSiblingUsageQuery({ repo: "" }).repo).toBeUndefined();
  });

  it("rejects a bad since, until or limit with a 400", () => {
    for (const q of [
      { since: "garbage" },
      { until: "garbage" },
      { limit: "0" },
      { limit: "abc" },
      { limit: "1.5" },
    ]) {
      expect(() => parseSiblingUsageQuery(q)).toThrow(BadRequestError);
    }
  });
});

describe("clampSiblingUsageLimit", () => {
  it("defaults to 500 and clamps to 1..1000", () => {
    expect(clampSiblingUsageLimit(undefined)).toBe(500);
    expect(clampSiblingUsageLimit(0)).toBe(1);
    expect(clampSiblingUsageLimit(99999)).toBe(1000);
    expect(clampSiblingUsageLimit(7)).toBe(7);
  });
});
