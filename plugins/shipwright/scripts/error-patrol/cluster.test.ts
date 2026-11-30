import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildConfirmMetadata, buildRelatedHints, isIssueActive } from "./cluster.ts";

describe("isIssueActive", () => {
  it("is true for an issue id in an active task's memberIssueIds", () => {
    const tasks = [
      { id: "error-1", metadata: { errorPatrol: { memberIssueIds: ["2", "3"] } } },
    ];
    expect(isIssueActive("3", tasks)).toBe(true);
  });
  it("still honors the exact id and prefix rule", () => {
    expect(isIssueActive("7", [{ id: "error-7" }])).toBe(true);
    expect(isIssueActive("7", [{ id: "error-7-obs" }])).toBe(true);
    expect(isIssueActive("7", [{ id: "error-77" }])).toBe(false);
  });
  it("ignores relatedIssueIds", () => {
    const tasks = [
      { id: "error-1", metadata: { errorPatrol: { relatedIssueIds: ["9"] } } },
    ];
    expect(isIssueActive("9", tasks)).toBe(false);
  });
  it("is false when no active task covers the issue (closed tasks are not passed in)", () => {
    expect(isIssueActive("5", [])).toBe(false);
    expect(isIssueActive("5", [{ id: "error-1", metadata: null }])).toBe(false);
  });
});

describe("buildRelatedHints — TLS family fixture", () => {
  const fx = JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "tls-family.json"), "utf8"),
  ) as { pairs: Array<[string, string]>; issueIds: string[] };

  it("yields relatedIssueIds on all four tasks, both sides of each pair", () => {
    const hints = buildRelatedHints(fx.pairs);
    expect(Object.keys(hints).sort()).toEqual([...fx.issueIds].sort());
    for (const [a, b] of fx.pairs) {
      expect(hints[a]).toContain(b);
      expect(hints[b]).toContain(a);
    }
  });
  it("drops self-pairs and duplicates", () => {
    expect(buildRelatedHints([["a", "a"], ["a", "b"], ["b", "a"]])).toEqual({
      a: ["b"],
      b: ["a"],
    });
  });
});

describe("buildConfirmMetadata — confirmed TLS family", () => {
  it("includes the survivor's own id and clears confirmed ids from related", () => {
    const meta = buildConfirmMetadata(
      "4N",
      { relatedIssueIds: ["71", "72", "74", "99"] },
      ["71", "72", "74"],
    );
    expect(meta.memberIssueIds).toEqual(["4N", "71", "72", "74"]);
    expect(meta.relatedIssueIds).toEqual(["99"]);
  });
  it("files nothing for any member issue id after the merge (no refile)", () => {
    const meta = buildConfirmMetadata("4N", null, ["71", "72", "74"]);
    const active = [{ id: "task-survivor", metadata: { errorPatrol: meta } }];
    for (const id of ["4N", "71", "72", "74"]) {
      expect(isIssueActive(id, active)).toBe(true);
    }
    expect(isIssueActive("99", active)).toBe(false);
  });
});
