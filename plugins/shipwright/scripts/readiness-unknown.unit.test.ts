import { describe, expect, test } from "bun:test";
import {
  effectiveResult,
  isUnknownExpired,
  UNKNOWN_GRACE_DAYS,
} from "./readiness-unknown.ts";

const SINCE = "2026-11-01T00:00:00.000Z";
const at = (iso: string) => new Date(iso);

describe("isUnknownExpired", () => {
  test("grace period is 7 days", () => {
    expect(UNKNOWN_GRACE_DAYS).toBe(7);
  });
  test("not expired at exactly 7 days, expired just after", () => {
    expect(isUnknownExpired(SINCE, at("2026-11-08T00:00:00.000Z"))).toBe(false);
    expect(isUnknownExpired(SINCE, at("2026-11-08T00:00:00.001Z"))).toBe(true);
  });
  test("missing or unparseable unknownSince is expired", () => {
    expect(isUnknownExpired(undefined, at(SINCE))).toBe(true);
    expect(isUnknownExpired("nope", at(SINCE))).toBe(true);
  });
});

describe("effectiveResult", () => {
  const now = at("2026-11-03T00:00:00.000Z");
  test("known results pass through", () => {
    for (const result of ["pass", "fail", "n/a"] as const) {
      expect(effectiveResult({ result }, now)).toBe(result);
    }
  });
  test("unknown within grace keeps its last known result", () => {
    expect(
      effectiveResult(
        { result: "unknown", lastResult: "pass", unknownSince: SINCE },
        now,
      ),
    ).toBe("pass");
  });
  test("unknown past grace counts as failing", () => {
    expect(
      effectiveResult(
        { result: "unknown", lastResult: "pass", unknownSince: SINCE },
        at("2026-11-09T00:00:00.000Z"),
      ),
    ).toBe("fail");
  });
  test("unknown with no previous result counts as failing immediately", () => {
    expect(
      effectiveResult({ result: "unknown", unknownSince: SINCE }, now),
    ).toBe("fail");
  });
});
