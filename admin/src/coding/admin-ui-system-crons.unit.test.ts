import { describe, expect, it } from "bun:test";
import { uncoveredRepos } from "./admin-ui-system-crons.ts";

describe("uncoveredRepos", () => {
  it("returns in-scope repos no covered repo matches, preserving order", () => {
    expect(uncoveredRepos(["a/x", "a/y", "a/z"], ["a/y", "b/other"])).toEqual([
      "a/x",
      "a/z",
    ]);
  });
  it("returns [] when all are covered or scope is empty", () => {
    expect(uncoveredRepos(["a/x"], ["a/x"])).toEqual([]);
    expect(uncoveredRepos([], ["a/x"])).toEqual([]);
  });
  it("treats everything as uncovered when nothing is covered", () => {
    expect(uncoveredRepos(["a/x"], [])).toEqual(["a/x"]);
  });
});
