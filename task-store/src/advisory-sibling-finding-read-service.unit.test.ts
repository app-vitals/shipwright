/**
 * task-store/src/advisory-sibling-finding-read-service.unit.test.ts
 *
 * Query parsing for GET /review-findings/advisory-siblings: filters are
 * trimmed and validated, bad input is a 400, and the page size is clamped.
 */

import { describe, expect, it } from "bun:test";
import {
  clampAdvisorySiblingLimit,
  parseAdvisorySiblingQuery,
} from "./advisory-sibling-finding-read-service.ts";
import { BadRequestError } from "./errors.ts";

describe("parseAdvisorySiblingQuery", () => {
  it("returns an empty filter for no params", () => {
    expect(parseAdvisorySiblingQuery({})).toEqual({
      repo: undefined,
      since: undefined,
      siblingRepo: undefined,
      verification: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });

  it("passes the filters through and treats empty strings as unset", () => {
    expect(
      parseAdvisorySiblingQuery({
        repo: "org/a",
        since: "2026-12-01T00:00:00.000Z",
        siblingRepo: "org/sib",
        verification: "verified",
        limit: "25",
        cursor: "abc",
      }),
    ).toEqual({
      repo: "org/a",
      since: "2026-12-01T00:00:00.000Z",
      siblingRepo: "org/sib",
      verification: "verified",
      limit: 25,
      cursor: "abc",
    });
    expect(parseAdvisorySiblingQuery({ repo: "", siblingRepo: "" }).repo).toBe(
      undefined,
    );
  });

  it("rejects a bad since, verification or limit with a 400", () => {
    for (const q of [
      { since: "garbage" },
      { verification: "maybe" },
      { limit: "0" },
      { limit: "abc" },
      { limit: "1.5" },
    ]) {
      expect(() => parseAdvisorySiblingQuery(q)).toThrow(BadRequestError);
    }
  });

  it("accepts every verification value", () => {
    for (const v of ["verified", "dropped", "unverified"]) {
      expect(parseAdvisorySiblingQuery({ verification: v }).verification).toBe(
        v as "verified",
      );
    }
  });
});

describe("clampAdvisorySiblingLimit", () => {
  it("defaults to 100 and clamps to 1..500", () => {
    expect(clampAdvisorySiblingLimit(undefined)).toBe(100);
    expect(clampAdvisorySiblingLimit(0)).toBe(1);
    expect(clampAdvisorySiblingLimit(9999)).toBe(500);
    expect(clampAdvisorySiblingLimit(7)).toBe(7);
  });
});
