import { describe, expect, test } from "bun:test";
import { isJavaTestFile, parseBugs } from "./java-source.ts";

describe("isJavaTestFile", () => {
  test("knows the test directories and file names", () => {
    for (const path of [
      "src/test/java/a/B.java",
      "tests/a/B.java",
      "test/a/B.java",
      "src/main/java/a/BTest.java",
      "src/a/BTests.java",
      "src/a/BTestCase.java",
      "src/a/TestB.java",
    ])
      expect(isJavaTestFile(path)).toBe(true);
  });

  test("leaves source files alone", () => {
    for (const path of [
      "src/main/java/a/B.java",
      "source/a/Contest.java",
      "src/a/Testing.java",
    ])
      expect(isJavaTestFile(path)).toBe(false);
  });
});

describe("parseBugs", () => {
  const header =
    "bug.id,revision.id.buggy,revision.id.fixed,report.id,report.url";
  const sha = "a".repeat(40);

  test("reads each row, keeping commas in the link", () => {
    const csv = `${header}\r\n3,${sha},${sha},X-1,https://example.com/a,b\n`;
    expect(parseBugs(csv)).toEqual([
      { id: "3", fixed: sha, url: "https://example.com/a,b" },
    ]);
  });

  test("drops rows whose id or fixed revision is not what it should be", () => {
    const csv = [
      header,
      `../1,${sha},${sha},X,u`,
      `2,${sha},--upload-pack=x,X,u`,
      `3,${sha},${sha},X,u`,
      `3,${sha},${sha},X,u`,
    ].join("\n");
    expect(parseBugs(csv).map((b) => b.id)).toEqual(["3"]);
  });

  test("refuses a file with another header", () => {
    expect(() => parseBugs("id,fixed\n1,2")).toThrow("header");
  });
});
