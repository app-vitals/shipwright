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

  test.each(["not json", "[1]", "null", `{"${url}": 3}`, `{"${url}": ""}`])(
    "rejects the override %p by name, without echoing it",
    (value) => {
      expect(() => repoLocation(url, value)).toThrow(
        "SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES must be a JSON object of URL to location",
      );
    },
  );
});
