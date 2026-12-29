import { describe, expect, test } from "bun:test";
import { repoLocation } from "./repo-location.ts";

const url = "https://example.com/org/repo.git";

describe("repoLocation", () => {
  test("is the URL itself unless an override names it", () => {
    expect(repoLocation(url, "")).toBe(url);
    expect(repoLocation(url, '{"https://example.com/other":"/x"}')).toBe(url);
    expect(repoLocation(url, JSON.stringify({ [url]: "/tmp/r" }))).toBe(
      "/tmp/r",
    );
  });

  test.each([
    "not json made-up-secret",
    '["/made-up-secret"]',
    "null",
    `{"${url}": 3, "made-up-secret": "/x"}`,
    `{"${url}": "", "made-up-secret": "/x"}`,
  ])("rejects the override %p by name, without echoing it", (value) => {
    let message = "";
    try {
      repoLocation(url, value);
    } catch (error) {
      message = (error as Error).message;
    }
    // Compared whole: `toThrow(string)` would accept an appended value.
    expect(message).toBe(
      "SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES must be a JSON object of URL to location",
    );
  });
});
