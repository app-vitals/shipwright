import { describe, expect, test } from "bun:test";
import { checkSet } from "./format.ts";
import {
  buildCase,
  describeFix,
  labelRanges,
  patchPaths,
  type SourceBug,
} from "./import-cases.ts";
import { entries } from "./test-cases.ts";

const lines = (...text: string[]) => `${text.join("\n")}\n`;
const file = (path: string, ...hunks: string[]) =>
  lines(
    `diff --git a/${path} b/${path}`,
    "index 1111111..2222222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks,
  );

describe("labelRanges", () => {
  test("labels the lines a hunk adds, one range per changed block", () => {
    const diff = file(
      "src/A.java",
      "@@ -1,5 +1,6 @@",
      " one",
      "-two",
      "+TWO",
      "+half",
      " three",
      "-four",
      "+FOUR",
      " five",
    );
    expect(labelRanges(diff)).toEqual([
      { file: "src/A.java", start: 2, end: 3 },
      { file: "src/A.java", start: 5, end: 5 },
    ]);
  });

  test("anchors a removal to the head line at the removal point", () => {
    const diff = file(
      "src/A.java",
      "@@ -1,3 +1,2 @@",
      " one",
      "-two",
      " three",
    );
    expect(labelRanges(diff)).toEqual([
      { file: "src/A.java", start: 2, end: 2 },
    ]);
  });

  test("anchors a removal at the end of a file to its last line", () => {
    const diff = file(
      "src/A.java",
      "@@ -4,3 +4,2 @@",
      " four",
      " five",
      "-six",
    );
    expect(labelRanges(diff)).toEqual([
      { file: "src/A.java", start: 5, end: 5 },
    ]);
  });

  test("reads content that looks like a header as content", () => {
    const diff = file(
      "src/A.java",
      "@@ -1,2 +1,2 @@",
      " one",
      "--- a/x",
      "+++ b/y",
    );
    expect(labelRanges(diff)).toEqual([
      { file: "src/A.java", start: 2, end: 2 },
    ]);
  });

  test("has no range for a file that is gone or emptied in the head", () => {
    const gone = lines(
      "diff --git a/src/A.java b/src/A.java",
      "deleted file mode 100644",
      "--- a/src/A.java",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-one",
    );
    expect(labelRanges(gone)).toEqual([]);
    expect(labelRanges(file("src/A.java", "@@ -1 +0,0 @@", "-one"))).toEqual(
      [],
    );
  });
});

describe("patchPaths", () => {
  test("lists the files a patch names", () => {
    const patch = `${file("src/B.java")}${file("src/A$1.java")}`;
    expect(patchPaths(patch)).toEqual(["src/A$1.java", "src/B.java"]);
  });

  test("refuses a name that could leave the tree or is not plain", () => {
    for (const bad of ["../A.java", "/etc/passwd", "src/a b.java", '"x"'])
      expect(patchPaths(file(bad))).toBeNull();
  });
});

describe("describeFix", () => {
  test("keeps at most three sentences of the message on one line", () => {
    expect(
      describeFix("Fix the count.\n\nIt was off. By one. More text."),
    ).toBe("Fix the count. It was off. By one.");
  });

  test("drops trailers and addresses", () => {
    const message = [
      "Fix the count, seen by <someone@example.com>",
      "",
      "git-svn-id: https://example.com/svn@1 abc",
      "Signed-off-by: A Person <a@example.com>",
    ].join("\n");
    expect(describeFix(message)).toBe("Fix the count, seen by");
  });

  test("drops credits to people and what migration tools added", () => {
    const message = [
      "Fix the count. Thanks to A Person.",
      "JIRA: X-1 Reported by A Person",
      "Submitted by A. Person.",
      "R=someone",
      "DELTA=3 (1 added, 0 deleted, 2 changed)",
      "Revision created by MOE tool push_codebase.",
      "MOE_MIGRATION=45",
      "--HG--",
      "extra : convert_revision : svn%3Aabc",
    ].join("\n");
    expect(describeFix(message)).toBe("Fix the count. JIRA: X-1");
  });

  test("is at most 600 characters, and empty for an empty message", () => {
    expect(describeFix("x".repeat(900)).length).toBe(600);
    expect(describeFix("git-svn-id: abc")).toBe("");
  });
});

describe("buildCase", () => {
  const bug: SourceBug = {
    repo: "https://example.com/org/repo.git",
    fixCommit: "c".repeat(40),
    headDate: "2026-01-02T00:00:00+00:00",
    message: "Guard the empty basket",
    issue: "https://example.com/issues/7",
    buggy: {
      commit: "c".repeat(40),
      patch: {
        repo: "https://example.com/org/meta",
        commit: "d".repeat(40),
        path: "patches/7.patch",
        direction: "forward",
      },
    },
    fixed: { commit: "c".repeat(40) },
    patchPaths: ["src/A.java"],
  };
  const common = {
    source: { id: "java", origin: "made-up", derivation: "made up" },
    toolVersion: "1.0.0",
    project: "Lang",
    bugId: "7",
    bug,
    changedFiles: ["src/A.java"],
  };
  const defect = buildCase({
    ...common,
    kind: "defect",
    labels: [{ file: "src/A.java", start: 2, end: 2 }],
  });
  const clean = buildCase({ ...common, kind: "clean", labels: [] });

  test("presents the fix reversed for a defect and forward for a clean", () => {
    expect([defect.head, defect.base]).toEqual([bug.buggy, bug.fixed]);
    expect([clean.head, clean.base]).toEqual([bug.fixed, bug.buggy]);
  });

  test("gives both kinds the same neutral title, id form and description", () => {
    for (const c of [defect, clean]) {
      expect(c.id).toBe("java-lang-7");
      expect(c.title).toBe("Change src/A.java");
      expect(c.description).toBe("");
    }
  });

  test("puts the message only in the label", () => {
    expect(defect.labels?.[0]?.description).toBe(bug.message);
    expect(defect.labels?.[0]?.evidence).toEqual({
      fixCommit: bug.fixCommit,
      issue: bug.issue,
    });
    expect(clean.labels).toBeUndefined();
    expect(clean.cleanReason).toBeDefined();
  });

  test("leaves out an issue link the format does not take", () => {
    const c = buildCase({
      ...common,
      bug: { ...bug, issue: "https://example.com/i?id=7" },
      kind: "defect",
      labels: [{ file: "src/A.java", start: 2, end: 2 }],
    });
    expect(c.labels?.[0]?.evidence).toEqual({ fixCommit: bug.fixCommit });
  });

  test("passes validation", () => {
    for (const c of [defect, clean])
      expect(
        checkSet("demo", entries({ [`${c.id}.json`]: c })).violations,
      ).toEqual([]);
  });
});
