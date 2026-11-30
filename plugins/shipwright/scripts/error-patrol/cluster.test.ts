import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRelatedHints, isIssueActive } from "./cluster.ts";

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
