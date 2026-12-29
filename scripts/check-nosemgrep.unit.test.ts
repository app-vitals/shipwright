import { describe, expect, it } from "bun:test";
import { findViolations, isExempt } from "./check-nosemgrep.ts";

const lines = (text: string) =>
  findViolations("src/a.ts", text).map((v) => v.line);

describe("findViolations", () => {
  it.each([
    "eval(x); // nosemgrep: a.b.rule-name -- input is a constant",
    "// nosemgrep: rule-name -- input is a constant",
    "# nosemgrep: rule-a, rule-b -- both fire on the same fixture",
    "/* nosemgrep: rule-name -- input is a constant */",
    "<!-- nosemgrep: rule-name -- static page -->",
  ])("accepts %p", (line) => {
    expect(lines(line)).toEqual([]);
  });

  // Semgrep honours every one of these, most of them for all rules.
  it.each([
    "eval(x); // nosemgrep",
    "eval(x); // nosemgrep -- reason but no rule id",
    "eval(x); // nosemgrep: rule-name",
    "eval(x); // nosemgrep: rule-name --",
    "eval(x); // nosemgrep: rule-name --   ",
    "/* nosemgrep: rule-name -- */",
    "<!-- nosemgrep: rule-name -- -->",
    "eval(x); // nosemgrep: rule-name (reason)",
    "eval(x); // nosemgrep: rule-name reason",
    "eval(x); // nosemgrep:rule-name -- reason",
    "eval(x); // nosemgrep rule-name -- reason",
    "eval(x); // nosemgrep= rule-name -- reason",
    "eval(x); // nosem: rule-name -- reason",
    "eval(x); // NOSEMGREP: rule-name -- reason",
    'run(cmd + " nosemgrep");',
  ])("rejects %p", (line) => {
    expect(lines(line)).toEqual([1]);
  });

  it("ignores names that Semgrep does not treat as an ignore comment", () => {
    expect(lines("bun scripts/check-nosemgrep.ts")).toEqual([]);
    expect(lines("//nosemgrep")).toEqual([]);
  });

  it("reports the path and 1-based line of each violation", () => {
    const found = findViolations("x.py", "ok\n# nosemgrep\nok\n# nosemgrep\n");
    expect(found.map((v) => [v.path, v.line])).toEqual([
      ["x.py", 2],
      ["x.py", 4],
    ]);
  });
});

describe("isExempt", () => {
  it("skips prose and the checker's own source and tests", () => {
    expect(isExempt("docs/testing.md")).toBe(true);
    expect(isExempt("site/src/page.mdx")).toBe(true);
    expect(isExempt("scripts/check-nosemgrep.ts")).toBe(true);
    expect(isExempt("scripts/check-nosemgrep.unit.test.ts")).toBe(true);
    expect(isExempt("scripts/semgrep-cli.integration.test.ts")).toBe(true);
  });

  it("checks everything else", () => {
    expect(isExempt("scripts/dev.ts")).toBe(false);
    expect(isExempt("admin/Dockerfile")).toBe(false);
    expect(isExempt("other/check-nosemgrep.ts")).toBe(false);
  });
});
