/**
 * task-store/src/commits-after-open.unit.test.ts
 * Pure calculation: commits added after a PR was opened.
 */

import { describe, expect, it } from "bun:test";
import {
  commitsAfterOpen,
  withCommitsAfterOpen,
} from "./commits-after-open.ts";

describe("commitsAfterOpen", () => {
  it("returns merge minus open when both counts are known", () => {
    expect(commitsAfterOpen(2, 5)).toBe(3);
  });

  it("returns 0 for a PR with no commits added after open", () => {
    expect(commitsAfterOpen(4, 4)).toBe(0);
  });

  it("returns null (not 0) when the count at open is unknown", () => {
    expect(commitsAfterOpen(null, 5)).toBeNull();
    expect(commitsAfterOpen(undefined, 5)).toBeNull();
  });

  it("returns null when the count at merge is unknown", () => {
    expect(commitsAfterOpen(3, null)).toBeNull();
    expect(commitsAfterOpen(3, undefined)).toBeNull();
  });

  it("returns null when both are unknown", () => {
    expect(commitsAfterOpen(null, null)).toBeNull();
  });

  it("clamps to 0 when the count at merge is lower than at open", () => {
    expect(commitsAfterOpen(6, 4)).toBe(0);
  });

  it("treats a recorded count of 0 as known", () => {
    expect(commitsAfterOpen(0, 3)).toBe(3);
  });
});

describe("withCommitsAfterOpen", () => {
  it("adds the derived field next to the raw counts", () => {
    const row = { id: "a", commitsAtOpen: 1, commitsAtMerge: 4 };
    expect(withCommitsAfterOpen(row)).toEqual({
      id: "a",
      commitsAtOpen: 1,
      commitsAtMerge: 4,
      commitsAfterOpen: 3,
    });
  });

  it("returns null for a record whose counts are null", () => {
    expect(
      withCommitsAfterOpen({ commitsAtOpen: null, commitsAtMerge: 4 })
        .commitsAfterOpen,
    ).toBeNull();
  });

  it("leaves a record with neither count key untouched", () => {
    const partial: { id: string; commitsAtOpen?: number } = { id: "a" };
    expect(withCommitsAfterOpen(partial) as unknown).toBe(partial);
  });
});
