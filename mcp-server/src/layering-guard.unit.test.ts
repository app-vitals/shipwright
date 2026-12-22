/**
 * mcp-server/src/layering-guard.unit.test.ts
 *
 * Guard for the "Layering rule" in docs/architecture.md: MCP tools are thin
 * adapters and "do not filter results after the fact". A tool must not
 * `.filter(...)` fetched rows by comparing a row field to a value, because
 * that value should be sent upstream as a query parameter so `total` and
 * `nextCursor` stay exact. The scanner is structural (the filter callback's
 * parameter compared against another value) and the current tree is held to an
 * explicit, reviewed allowlist of filters the upstream cannot express.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { POST_FILTER_ALLOWLIST, scanToolSource } from "./layering-guard.ts";

const TOOLS_DIR = join(import.meta.dir, "tools");

describe("scanToolSource fixtures: violations are detected", () => {
  it("flags comparing a row field to an input filter", () => {
    const v = scanToolSource(
      `const rows = asRows(body.tasks).filter((t) => t.status === args.status);\n`,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(1);
  });

  it("flags reversed operands, loose/negated operators and block bodies", () => {
    expect(
      scanToolSource(`rows.filter((r) => args.repo === r.repo);`).length,
    ).toBe(1);
    expect(scanToolSource(`rows.filter((r) => r.repo != repo);`).length).toBe(
      1,
    );
    expect(
      scanToolSource(`rows.filter((r) => {\n  return r.kind === kind;\n});`)
        .length,
    ).toBe(1);
  });

  it("flags set/array membership of a row field and method-chained fields", () => {
    expect(
      scanToolSource(`rows.filter((t) => !DONE.has(String(t.status)));`).length,
    ).toBe(1);
    expect(
      scanToolSource(`rows.filter((t) => ids.includes(t.id));`).length,
    ).toBe(1);
    expect(
      scanToolSource(`rows.filter((a) => a.name.toLowerCase() === lower);`)
        .length,
    ).toBe(1);
  });

  it("handles nested parens and a multi-line call", () => {
    const v = scanToolSource(
      `const x = rows\n  .filter(\n    (p) => (p.state === wanted),\n  )\n  .map(f);\n`,
    );
    expect(v.length).toBe(1);
    expect(v[0]?.line).toBe(2);
  });
});

describe("scanToolSource fixtures: compliant source passes", () => {
  it("allows type guards, truthiness and non-row predicates", () => {
    expect(
      scanToolSource(
        `a.filter(isRow);\na.filter(Boolean);\na.filter((x): x is string => typeof x === "string");\na.filter((f) => f !== null);\na.filter((f) => f !== "id");\nn.filter((n) => !n.startsWith("More rows:"));\n`,
      ),
    ).toEqual([]);
  });

  it("allows typeof shape checks on upstream rows", () => {
    expect(
      scanToolSource(
        `a.filter((a) => typeof a.id === "string" && typeof a.name === "string");`,
      ),
    ).toEqual([]);
  });

  it("allows filtering that never touches a row field comparison", () => {
    expect(
      scanToolSource(`rows.filter((r) => rows.some((o) => o.id));`),
    ).toEqual([]);
  });

  it("ignores filter calls in comments and strings", () => {
    expect(
      scanToolSource(
        `// rows.filter((t) => t.status === s)\nconst s = "rows.filter((t) => t.status === s)";\n`,
      ),
    ).toEqual([]);
  });
});

describe("scanToolSource fixtures: every covered form is flagged", () => {
  it("flags .find, .findLast, .findIndex, .some and .every callbacks", () => {
    for (const m of ["find", "findLast", "findIndex", "some", "every"]) {
      expect(
        scanToolSource(`rows.${m}((r) => r.repo === args.repo);`).length,
      ).toBe(1);
    }
  });

  it("flags .reduce comparing a member of the row (second parameter)", () => {
    const v = scanToolSource(
      `rows.reduce((acc, r) => (r.repo === args.repo ? acc + 1 : acc), 0);`,
    );
    expect(v.length).toBe(1);
  });

  it("flags function-expression callbacks", () => {
    expect(
      scanToolSource(`rows.filter(function (r) { return r.a === b; });`).length,
    ).toBe(1);
  });

  it("flags for...of loops comparing a member of the row, braced or not", () => {
    expect(
      scanToolSource(
        `for (const r of rows) {\n  if (r.repo !== args.repo) continue;\n  out.push(r);\n}\n`,
      ).length,
    ).toBe(1);
    expect(
      scanToolSource(`for (const r of rows) if (r.repo === x) out.push(r);`)
        .length,
    ).toBe(1);
  });

  it("does not flag loops, finds or reduces that never compare a row member", () => {
    expect(
      scanToolSource(
        `for (const r of rows) out.push(r.id);\nrows.reduce((n, r) => n + Number(r.count), 0);\nrows.find(isRow);\nrows.some((r) => r.ok);\n`,
      ),
    ).toEqual([]);
  });
});

describe("MCP tools obey the layering rule (real tree)", () => {
  const files = readdirSync(TOOLS_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  it("finds tool files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  for (const file of files) {
    it(`tools/${file}`, () => {
      const src = readFileSync(join(TOOLS_DIR, file), "utf8");
      const unexpected = scanToolSource(src).filter(
        (v) =>
          !POST_FILTER_ALLOWLIST.some(
            (a) => a.file === file && v.snippet.includes(a.snippet),
          ),
      );
      expect(unexpected).toEqual([]);
    });
  }

  it("every allowlist entry has a reason and still matches a real filter (no stale entries)", () => {
    for (const a of POST_FILTER_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(files).toContain(a.file);
      const src = readFileSync(join(TOOLS_DIR, a.file), "utf8");
      expect(
        scanToolSource(src).some((v) => v.snippet.includes(a.snippet)),
      ).toBe(true);
    }
  });
});
