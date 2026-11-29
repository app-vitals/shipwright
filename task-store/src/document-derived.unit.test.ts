/**
 * task-store/src/document-derived.unit.test.ts
 * Unit tests for the prUrl parser and PullRequest.state -> prState mapping.
 */

import { describe, expect, it } from "bun:test";
import { parseGithubPrUrl, toDocumentPrState } from "./document-derived.ts";

describe("parseGithubPrUrl", () => {
  it("parses a canonical GitHub PR URL", () => {
    expect(parseGithubPrUrl("https://github.com/org/repo/pull/12")).toEqual({
      repo: "org/repo",
      prNumber: 12,
    });
  });

  it("tolerates a trailing slash, subpath, query and fragment", () => {
    for (const url of [
      "https://github.com/org/repo/pull/12/",
      "https://github.com/org/repo/pull/12/files",
      "https://github.com/org/repo/pull/12?diff=split",
      "https://github.com/org/repo/pull/12#issuecomment-1",
    ]) {
      expect(parseGithubPrUrl(url)).toEqual({ repo: "org/repo", prNumber: 12 });
    }
  });

  it("accepts www.github.com", () => {
    expect(parseGithubPrUrl("https://www.github.com/o/r.x/pull/3")).toEqual({
      repo: "o/r.x",
      prNumber: 3,
    });
  });

  it("returns null for non-GitHub hosts", () => {
    expect(parseGithubPrUrl("https://gitlab.com/org/repo/pull/12")).toBeNull();
    expect(
      parseGithubPrUrl("https://github.com.evil.io/org/repo/pull/12"),
    ).toBeNull();
  });

  it("returns null for invalid or non-PR URLs", () => {
    for (const url of [
      "",
      "not a url",
      "https://github.com/org/repo",
      "https://github.com/org/repo/issues/12",
      "https://github.com/org/repo/pull/abc",
      "https://github.com/org/repo/pull/0",
      "https://github.com/org/repo/pull/-1",
      "https://github.com/org/repo/pull/1.5",
      "https://github.com/org/repo/pull/99999999999999999999",
      "ftp://github.com/org/repo/pull/12",
    ]) {
      expect(parseGithubPrUrl(url)).toBeNull();
    }
  });

  it("returns null for null/undefined", () => {
    expect(parseGithubPrUrl(null)).toBeNull();
    expect(parseGithubPrUrl(undefined)).toBeNull();
  });
});

describe("toDocumentPrState", () => {
  it("maps each PullRequest state through", () => {
    expect(toDocumentPrState("open")).toBe("open");
    expect(toDocumentPrState("merged")).toBe("merged");
    expect(toDocumentPrState("closed")).toBe("closed");
  });

  it("maps a missing record to null", () => {
    expect(toDocumentPrState(undefined)).toBeNull();
    expect(toDocumentPrState(null)).toBeNull();
  });
});
