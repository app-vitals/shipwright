/**
 * task-store/src/readiness-summary-service.unit.test.ts
 * The catalogue-version rule: a snapshot from an older catalogue is stale.
 */

import { describe, expect, it } from "bun:test";
import { isOldCatalogue } from "./readiness-summary-service.ts";

describe("isOldCatalogue", () => {
  it("treats version 1 as old", () => {
    expect(isOldCatalogue("1")).toBe(true);
  });
  it("treats version 2 as old", () => {
    expect(isOldCatalogue("2")).toBe(true);
  });
  it("treats version 3 as old", () => {
    expect(isOldCatalogue("3")).toBe(true);
  });
  it("treats version 4 as old", () => {
    expect(isOldCatalogue("4")).toBe(true);
  });
  it("treats the current version as current", () => {
    expect(isOldCatalogue("5")).toBe(false);
  });
  it("treats a newer version as current", () => {
    expect(isOldCatalogue("6")).toBe(false);
  });
  it("treats a missing or unparseable version as current (never re-read as old)", () => {
    expect(isOldCatalogue(undefined)).toBe(false);
    expect(isOldCatalogue(null)).toBe(false);
    expect(isOldCatalogue("")).toBe(false);
    expect(isOldCatalogue("x")).toBe(false);
  });
});
