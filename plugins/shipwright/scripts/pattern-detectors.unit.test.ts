/**
 * plugins/shipwright/scripts/pattern-detectors.unit.test.ts
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  detectForbiddenPath,
  detectForbiddenPattern,
  detectImportBoundary,
  runPattern,
  stripComments,
} from "./pattern-detectors.ts";

const pat = (id: string, detector: Record<string, unknown>, paths: string[]) =>
  ({ id, detector: { type: "x", ...detector }, paths }) as never;

describe("forbidden-pattern", () => {
  const p = pat("no-raw", { pattern: "\\$queryRaw" }, ["src/**"]);
  test("positive: reports file, line, snippet, id", () => {
    const v = detectForbiddenPattern(p, [
      { path: "src/a.ts", content: "const x = 1;\n  db.$queryRaw(q);\n" },
    ]);
    expect(v).toEqual([
      {
        patternId: "no-raw",
        file: "src/a.ts",
        line: 2,
        snippet: "db.$queryRaw(q);",
      },
    ]);
  });
  test("negative: clean file and out-of-scope path", () => {
    expect(
      detectForbiddenPattern(p, [
        { path: "src/a.ts", content: "ok()" },
        { path: "test/b.ts", content: "$queryRaw" },
      ]),
    ).toEqual([]);
  });
  test("comments neither trip nor hide", () => {
    const content =
      "// $queryRaw in prose\n/* $queryRaw\n */\nreal; $queryRaw();";
    const v = detectForbiddenPattern(p, [{ path: "src/a.ts", content }]);
    expect(v.map((x) => x.line)).toEqual([4]);
  });
  test("comment markers inside strings do not hide code", () => {
    const content = 'const u = "http://x"; $queryRaw();';
    expect(
      detectForbiddenPattern(p, [{ path: "src/a.ts", content }]),
    ).toHaveLength(1);
  });
  test("deterministic order and one hit per line", () => {
    const v = detectForbiddenPattern(p, [
      { path: "src/b.ts", content: "$queryRaw $queryRaw" },
      { path: "src/a.ts", content: "x\n$queryRaw" },
    ]);
    expect(v.map((x) => `${x.file}:${x.line}`)).toEqual([
      "src/a.ts:2",
      "src/b.ts:1",
    ]);
  });
  test("flags: g/y are stripped, i is honored", () => {
    const content = "x\nDB.$QUERYRAW(q);\n$queryRaw();";
    const ci = pat("ci", { pattern: "\\$queryraw", flags: "giy" }, ["**"]);
    // y (sticky) left in would anchor at lastIndex and miss line 2.
    expect(
      detectForbiddenPattern(ci, [{ path: "a.ts", content }]).map(
        (x) => x.line,
      ),
    ).toEqual([2, 3]);
    const cs = pat("cs", { pattern: "\\$queryraw" }, ["**"]);
    expect(detectForbiddenPattern(cs, [{ path: "a.ts", content }])).toEqual([]);
  });
  test("non-JS files are matched raw: https:// and apostrophes do not hide hits", () => {
    const q = pat("curl", { pattern: "insecure" }, ["**"]);
    const v = detectForbiddenPattern(q, [
      { path: "run.sh", content: "curl https://h --insecure\n" },
      { path: "doc.md", content: "it's fine\nuse insecure mode\n" },
      { path: "ci.yml", content: "# insecure in a yaml comment\n" },
    ]);
    expect(v.map((x) => `${x.file}:${x.line}`)).toEqual([
      "ci.yml:1",
      "doc.md:2",
      "run.sh:1",
    ]);
  });
  test("missing pattern throws", () => {
    expect(() => detectForbiddenPattern(pat("a", {}, ["**"]), [])).toThrow(
      /detector.pattern/,
    );
  });
});

describe("import-boundary", () => {
  const p = pat("no-db", { from: ["@prisma/client", "**/prisma-client*"] }, [
    "routes/**",
  ]);
  test("positive: static, side-effect, dynamic, require, re-export", () => {
    const content = [
      'import { PrismaClient } from "@prisma/client";',
      'import "@prisma/client";',
      'const m = await import("@prisma/client");',
      'const r = require("@prisma/client");',
      'export * from "@prisma/client";',
    ].join("\n");
    const v = detectImportBoundary(p, [{ path: "routes/a.ts", content }]);
    expect(v.map((x) => x.line)).toEqual([1, 2, 3, 4, 5]);
    expect(v[0]?.snippet).toBe(
      'import { PrismaClient } from "@prisma/client";',
    );
  });
  test("relative imports match on the path resolved against the importer", () => {
    const q = pat("rel", { from: ["src/prisma-client*"] }, ["routes/**"]);
    const content = 'import { db } from "../src/prisma-client.ts";';
    expect(
      detectImportBoundary(q, [{ path: "routes/a.ts", content }]),
    ).toHaveLength(1);
    // Same specifier one level deeper resolves to routes/src/..., no match.
    expect(
      detectImportBoundary(q, [{ path: "routes/sub/a.ts", content }]),
    ).toEqual([]);
  });
  test("multi-line import reports the module line", () => {
    const content = 'import {\n  A,\n  B,\n} from "@prisma/client";';
    expect(
      detectImportBoundary(p, [{ path: "routes/a.ts", content }])[0]?.line,
    ).toBe(4);
  });
  test("negative: other modules and out-of-scope files", () => {
    expect(
      detectImportBoundary(p, [
        { path: "routes/a.ts", content: 'import x from "hono";' },
        { path: "lib/b.ts", content: 'import x from "@prisma/client";' },
      ]),
    ).toEqual([]);
  });
  test("commented-out import is ignored", () => {
    const content =
      '// import x from "@prisma/client";\n/* import y from "@prisma/client" */';
    expect(detectImportBoundary(p, [{ path: "routes/a.ts", content }])).toEqual(
      [],
    );
  });
  test("allow_type_imports skips import type only", () => {
    const q = pat("t", { from: "@prisma/client", allow_type_imports: true }, [
      "**",
    ]);
    const content =
      'import type { Prisma } from "@prisma/client";\nimport { PrismaClient } from "@prisma/client";';
    expect(
      detectImportBoundary(q, [{ path: "a.ts", content }]).map((x) => x.line),
    ).toEqual([2]);
  });
  test("missing from throws", () => {
    expect(() => detectImportBoundary(pat("a", {}, ["**"]), [])).toThrow(
      /detector.from/,
    );
  });
});

describe("forbidden-path", () => {
  const p = pat("no-claude-json", {}, ["**/*.bak", "legacy/**"]);
  test("positive: matching files are violations, sorted", () => {
    const v = detectForbiddenPath(p, [
      { path: "legacy/z.ts", content: "" },
      { path: "a/x.bak", content: "" },
      { path: "src/ok.ts", content: "" },
    ]);
    expect(v.map((x) => x.file)).toEqual(["a/x.bak", "legacy/z.ts"]);
    expect(v[0]).toMatchObject({
      patternId: "no-claude-json",
      snippet: "a/x.bak",
    });
  });
  test("negative: no matching files", () => {
    expect(
      detectForbiddenPath(p, [{ path: "src/ok.ts", content: "" }]),
    ).toEqual([]);
  });
});

describe("stripComments", () => {
  test("preserves length and newlines", () => {
    const s = "a // c\n/* x\ny */ b";
    const out = stripComments(s);
    expect(out.length).toBe(s.length + 0);
    expect(out.split("\n")).toHaveLength(3);
  });
});

describe("runPattern", () => {
  test("walks a checkout and skips node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "pd-"));
    for (const [f, c] of Object.entries({
      "src/a.ts": "bad();",
      "node_modules/x/a.ts": "bad();",
    })) {
      mkdirSync(dirname(join(root, f)), { recursive: true });
      writeFileSync(join(root, f), c);
    }
    const v = runPattern(
      root,
      pat("p", { type: "forbidden-pattern", pattern: "bad" }, ["**/*.ts"]),
    );
    expect(v.map((x) => x.file)).toEqual(["src/a.ts"]);
  });
});

describe("forbidden-pattern allow", () => {
  const files = [
    { path: "src/a.ts", content: 'grant("*");\ngrant("*"); // dev only\n' },
  ];
  test("skips a line matching an allow regex", () => {
    const p = pat("g", { pattern: "grant", allow: ["dev only"] }, ["src/**"]);
    expect(detectForbiddenPattern(p, files).map((v) => v.line)).toEqual([1]);
  });
  test("rejects a malformed allow option", () => {
    for (const allow of [4, [""], ["("]]) {
      const p = pat("g", { pattern: "grant", allow }, ["src/**"]);
      expect(() => detectForbiddenPattern(p, [])).toThrow("g: detector.allow");
    }
  });
});
