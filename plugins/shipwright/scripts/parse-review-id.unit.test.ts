// Unit tests for parse-review-id.ts — pure parsing, no I/O.

import { describe, expect, it } from "bun:test";
import { parseReviewId } from "./parse-review-id";

describe("parseReviewId", () => {
  it("returns the numeric id from a posted review URL fragment", () => {
    expect(
      parseReviewId(
        "https://github.com/app-vitals/shipwright/pull/12#pullrequestreview-1234567890",
      ),
    ).toBe("1234567890");
  });

  it("returns nothing for a URL without the review fragment", () => {
    expect(
      parseReviewId("https://github.com/app-vitals/shipwright/pull/12"),
    ).toBeNull();
    expect(
      parseReviewId(
        "https://github.com/app-vitals/shipwright/pull/12#issuecomment-99",
      ),
    ).toBeNull();
  });

  it("returns nothing for empty, missing or null input", () => {
    expect(parseReviewId("")).toBeNull();
    expect(parseReviewId(undefined)).toBeNull();
    expect(parseReviewId(null)).toBeNull();
  });

  it("returns nothing when the review id is not numeric", () => {
    expect(
      parseReviewId(
        "https://github.com/app-vitals/shipwright/pull/12#pullrequestreview-abc",
      ),
    ).toBeNull();
    expect(
      parseReviewId(
        "https://github.com/app-vitals/shipwright/pull/12#pullrequestreview-12ab",
      ),
    ).toBeNull();
    expect(
      parseReviewId(
        "https://github.com/app-vitals/shipwright/pull/12#pullrequestreview-",
      ),
    ).toBeNull();
  });
});
