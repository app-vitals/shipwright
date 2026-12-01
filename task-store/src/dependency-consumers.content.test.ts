/**
 * Guard: every consumer of a task's `dependencies` entries must go through
 * parseDependency()/dependencyIds() (dependency.ts, mirrored in admin) — an
 * entry may be `ID@released|deployed`, so reading it raw as an id is a bug.
 * Fails if a consumer file indexes/iterates raw `dependencies` entries.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..", "..");

const CONSUMERS: Array<{ file: string; helpers: RegExp }> = [
  { file: "task-store/src/blocked-by.ts", helpers: /parseDependency\(/ },
  { file: "task-store/src/ready.ts", helpers: /parseDependency\(/ },
  { file: "task-store/src/task-service.ts", helpers: /dependencyIds\(/ },
  { file: "task-store/src/session-service.ts", helpers: /dependencyIds\(/ },
  {
    file: "admin/src/coding/admin-ui-work-item-pages.ts",
    helpers: /parseDependency\(/,
  },
];

// Raw uses: iterating / flat-mapping / spreading / `in:`-querying the raw
// array. The helpers always wrap `.dependencies` in a call, so a `.dependencies`
// followed by one of these is raw.
const RAW_PATTERNS: RegExp[] = [
  /(?:const|let)\s+\w*[iI]d\s+of\s+[\w.]*dependencies\b/, // for (const depId of t.dependencies)
  /flatMap\(\s*\(?\s*\w+(?::\s*\w+)?\s*\)?\s*=>\s*\w+\.dependencies/, // flatMap(t => t.dependencies)
  /in:\s*[\w.]*dependencies\b/, // { id: { in: task.dependencies } }
  /dependsOn:\s*[\w.]*dependencies\s*(\?\?\s*\[\])?\s*,/, // dependsOn: t.dependencies
  /listField\(\s*"Dependencies"\s*,\s*[\w.]*dependencies/, // raw list render
  /\.dependencies\s*(\?\?\s*\[\])?\)?\s*\.(?:map|forEach|filter|includes|has)\((?!\s*\(?\w+\)?\s*=>\s*parseDependency\()/, // raw array method (a parseDependency callback is fine)
];

describe("dependency consumers parse entries (no raw id reads)", () => {
  for (const { file, helpers } of CONSUMERS) {
    const src = readFileSync(join(repoRoot, file), "utf8");
    const code = src
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");

    it(`${file} uses a parse helper`, () => {
      expect(code).toMatch(helpers);
    });

    it(`${file} never indexes raw dependencies entries`, () => {
      for (const re of RAW_PATTERNS) {
        const m = code.match(re);
        expect(m ? m[0] : null).toBeNull();
      }
    });
  }

  it("the guard itself flags raw usage", () => {
    expect(
      RAW_PATTERNS.some((re) =>
        re.test("for (const depId of task.dependencies ?? []) {"),
      ),
    ).toBe(true);
    expect(
      RAW_PATTERNS.some((re) =>
        re.test("for (const depId of dependencyIds(task.dependencies)) {"),
      ),
    ).toBe(false);
  });
});
