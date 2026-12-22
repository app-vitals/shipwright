/**
 * admin/src/coding/layering-guard.unit.test.ts
 *
 * Guard for the "Layering rule" in docs/architecture.md for the admin coding route handlers: a
 * handler must not construct `ForbiddenError`, answer a literal 403, or use
 * the Prisma client directly. The scanner is structural (masked source, parsed
 * import specifiers) and the real tree is held to a per-occurrence allowlist.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  HANDLER_ALLOWLIST,
  HANDLER_FILES,
  scanHandlerSource,
  staleAllowances,
  unallowedViolations,
} from "./layering-guard.ts";

const BASE = import.meta.dir;

describe("scanHandlerSource fixtures: violations are detected", () => {
  it("flags an access rule added to a handler (ForbiddenError)", () => {
    const v = scanHandlerSource(
      `app.get("/x", (c) => {\n  if (!ok) throw new ForbiddenError("no");\n  return c.json({});\n});\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["forbidden-error", 2]]);
  });

  it("flags a literal 403 response", () => {
    const v = scanHandlerSource(
      `app.get("/x", (c) => c.json({ error: "no" }, 403));\n`,
    );
    expect(v.map((x) => x.kind)).toEqual(["forbidden-response"]);
  });

  it("flags a 403 set as a Response status option", () => {
    const v = scanHandlerSource(
      `app.get("/x", () => {\n  return new Response(body, {\n    status: 403,\n  });\n});\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["forbidden-response", 3]]);
    expect(
      scanHandlerSource(`return new Response(b, { status:403 });`).length,
    ).toBe(1);
  });

  it("flags a 403 set with c.status(403)", () => {
    const v = scanHandlerSource(
      `app.get("/x", (c) => {\n  c.status(403);\n  return c.text("no");\n});\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["forbidden-response", 2]]);
  });

  it("does not flag other statuses or an OpenAPI 403 response key", () => {
    expect(
      scanHandlerSource(
        `c.status(404);\nnew Response(b, { status: 4030 });\nconst r = { 403: { description: "Forbidden" } };\n`,
      ),
    ).toEqual([]);
  });

  it("flags direct Prisma use: value imports and model calls", () => {
    expect(
      scanHandlerSource(`import { PrismaClient } from "@prisma/client";`)
        .length,
    ).toBe(1);
    expect(
      scanHandlerSource(
        `import { client } from "@app-vitals/agent-admin/prisma/client/client.ts";`,
      ).length,
    ).toBe(1);
    expect(
      scanHandlerSource(`const rows = await prisma.agentCronRun.findMany({});`)
        .length,
    ).toBe(1);
    expect(
      scanHandlerSource(`await prisma.$transaction(async (tx) => {});`).length,
    ).toBe(1);
  });
});

describe("scanHandlerSource fixtures: compliant source passes", () => {
  it("allows type-only Prisma imports", () => {
    expect(
      scanHandlerSource(
        `import type { PrismaClient } from "@prisma/client";\nimport { type Prisma } from "@prisma/client";\n`,
      ),
    ).toEqual([]);
  });

  it("ignores ForbiddenError, 403 and prisma calls in comments and strings", () => {
    expect(
      scanHandlerSource(
        `// throw new ForbiddenError("x")\n/* c.json({}, 403) */\n// { status: 403 } and c.status(403)\nconst s = "prisma.run.findMany()";\nconst d = "throw new ForbiddenError()";\n`,
      ),
    ).toEqual([]);
  });

  it("allows catching ForbiddenError and calling a policy function", () => {
    expect(
      scanHandlerSource(
        `if (e instanceof ForbiddenError) throw e;\nassertAccess(principal, args);\n`,
      ),
    ).toEqual([]);
  });
});

describe("unallowedViolations is per occurrence, not per file", () => {
  const src = `a(() => { throw new ForbiddenError("reviewed rule"); });\nb(() => { throw new ForbiddenError("new rule"); });\n`;
  const allow = [
    {
      file: "api.ts",
      kind: "forbidden-error" as const,
      snippet: "reviewed rule",
      reason: "fixture: one reviewed occurrence only",
    },
  ];

  it("a new ForbiddenError next to an allowed one still fails", () => {
    const left = unallowedViolations("api.ts", scanHandlerSource(src), allow);
    expect(left.map((v) => v.line)).toEqual([2]);
  });

  it("an entry of one kind does not excuse another kind on the same line", () => {
    const v = scanHandlerSource(
      `x(() => { throw new ForbiddenError("reviewed rule"); }, 403);`,
    );
    expect(unallowedViolations("api.ts", v, allow).map((x) => x.kind)).toEqual([
      "forbidden-response",
    ]);
  });

  it("a new line identical to an allowed one still fails (count-bound)", () => {
    const dup = `a(() => c.json({ error: "Forbidden" }, 403));\nb(() => c.json({ error: "Forbidden" }, 403));\n`;
    const one = [
      {
        file: "api.ts",
        kind: "forbidden-response" as const,
        snippet: '{ error: "Forbidden" }, 403',
        reason: "fixture: one reviewed occurrence only",
      },
    ];
    const v = scanHandlerSource(dup);
    expect(unallowedViolations("api.ts", v, one).map((x) => x.line)).toEqual([
      2,
    ]);
    expect(
      unallowedViolations("api.ts", v, [{ ...one[0]!, count: 2 }]),
    ).toEqual([]);
  });

  it("an entry matching fewer occurrences than its count is stale", () => {
    const v = scanHandlerSource(src);
    expect(staleAllowances("api.ts", v, allow)).toEqual([]);
    expect(
      staleAllowances("api.ts", v, [{ ...allow[0]!, count: 2 }]).length,
    ).toBe(1);
    expect(
      staleAllowances("api.ts", v, [{ ...allow[0]!, snippet: "gone" }]).length,
    ).toBe(1);
  });
});

describe("handlers obey the layering rule (real tree)", () => {
  it("names files to scan", () => {
    expect(HANDLER_FILES.length).toBeGreaterThan(0);
  });

  for (const file of HANDLER_FILES) {
    it(file, () => {
      const src = readFileSync(join(BASE, file), "utf8");
      expect(unallowedViolations(file, scanHandlerSource(src))).toEqual([]);
    });
  }

  it("every allowlist entry has a reason and still matches its occurrences (no stale entries)", () => {
    for (const a of HANDLER_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(HANDLER_FILES).toContain(a.file);
    }
    for (const file of HANDLER_FILES) {
      const src = readFileSync(join(BASE, file), "utf8");
      expect(staleAllowances(file, scanHandlerSource(src))).toEqual([]);
    }
  });
});
