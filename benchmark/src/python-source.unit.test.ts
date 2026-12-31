import { describe, expect, test } from "bun:test";
import { isPythonTestFile, parseInfo, repoUrl } from "./python-source.ts";

describe("isPythonTestFile", () => {
  test("knows the test directories and file names", () => {
    for (const path of [
      "test/a.py",
      "tests/data/a.json",
      "pkg/testing/a.py",
      "pkg/test_a.py",
      "pkg/a_test.py",
      "conftest.py",
      "pkg/tests.py",
    ])
      expect(isPythonTestFile(path)).toBe(true);
  });

  test("leaves source files alone", () => {
    for (const path of [
      "pkg/testing.py",
      "pkg/contest.py",
      "pkg/attest_a.py",
      "pkg/latest.py",
    ])
      expect(isPythonTestFile(path)).toBe(false);
  });
});

describe("parseInfo", () => {
  test("reads quoted values, with spaces around the sign or the line", () => {
    const info = parseInfo('a="1"  \r\nb ="2"\nc= "x=y" \nd=4\n# e="5"\n');
    expect([...info]).toEqual([
      ["a", "1"],
      ["b", "2"],
      ["c", "x=y"],
    ]);
  });
});

describe("repoUrl", () => {
  test("takes an https GitHub repository, with or without a slash", () => {
    for (const url of [
      "https://github.com/owner/some.repo",
      "https://github.com/owner/some.repo/",
      "https://github.com/owner/some.repo.git",
    ])
      expect(repoUrl(url)).toBe("https://github.com/owner/some.repo.git");
  });

  test("refuses anything else", () => {
    for (const url of [
      "",
      "http://github.com/o/r",
      "git://github.com/o/r",
      "git@github.com:o/r",
      "https://example.com/o/r",
      "https://github.com.example.com/o/r",
      "https://user@github.com/o/r",
      "https://github.com/o",
      "https://github.com/o/r/tree/main",
      "https://github.com/o/..",
      "https://github.com/o/r?x=1",
      "--upload-pack=x",
    ])
      expect(repoUrl(url)).toBeUndefined();
  });
});
