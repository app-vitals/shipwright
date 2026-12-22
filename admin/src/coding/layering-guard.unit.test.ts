/**
 * admin/src/coding/layering-guard.unit.test.ts
 *
 * Guard for the "Layering rule" in docs/architecture.md for the admin coding route handlers: a
 * handler must not construct `ForbiddenError`, answer a literal 403, or use
 * the Prisma client directly. The scanner is structural (masked source, parsed
 * import specifiers) and the real tree is held to a per-occurrence allowlist.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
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

describe("scanHandlerSource fixtures: role gates and direct access rules", () => {
  const kinds = (src: string) => scanHandlerSource(src).map((v) => v.kind);

  it("flags isAdmin used as a condition, in each position", () => {
    for (const src of [
      `if (isAdmin) return all();`,
      `if (!isAdmin) return none();`,
      `const v = isAdmin ? a : b;`,
      `const v = ok && isAdmin;`,
      `const v = c.var.isAdmin === true ? a : b;`,
      `if (x || c.var.isAdmin) go();`,
    ]) {
      expect(kinds(src)).toEqual(["role-gate"]);
    }
  });

  it("flags a role compared to a literal", () => {
    expect(kinds(`const m = scope.role === "member";`)).toEqual(["role-gate"]);
    expect(kinds(`if (caller.role !== "owner") deny();`)).toEqual([
      "role-gate",
    ]);
  });

  it("does not flag isAdmin passed on as an argument or typed as a parameter", () => {
    expect(
      kinds(
        `const view = await resolveView(c.var.isAdmin, c.var.userEmail);\nasync function f(userEmail: string, isAdmin: boolean) {}\nconst x = { isAdmin: c.var.isAdmin };\n`,
      ),
    ).toEqual([]);
  });

  it("flags an account, agent or email compared to another value", () => {
    expect(kinds(`if (agent.accountId !== selectedAccountId) deny();`)).toEqual(
      ["access-rule"],
    );
    expect(kinds(`rows.filter((a) => a.accountId === picked);`)).toEqual([
      "access-rule",
    ]);
    expect(kinds(`if (owner === c.var.userEmail) ok();`)).toEqual([
      "access-rule",
    ]);
    expect(kinds(`if (a.agentId === b.agentId) ok();`)).toEqual([
      "access-rule",
    ]);
  });

  it("does not flag null or undefined tests, typeof shape checks, or prose", () => {
    expect(
      kinds(
        `if (accountId !== null) go();\nif (a.accountId === undefined) go();\nconst s = typeof scope.accountId === "string";\n// if (isAdmin) and accountId === x are policy rules\nconst t = "if (isAdmin) x";\n`,
      ),
    ).toEqual([]);
  });

  it("reports line numbers and one violation per kind per line", () => {
    const v = scanHandlerSource(
      `const a = 1;\nif (isAdmin && c.var.isAdmin) go();\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["role-gate", 2]]);
  });

  it("an allowlist entry for one kind does not excuse the other", () => {
    const v = scanHandlerSource(`if (isAdmin) pick(a.accountId === b);`);
    const allow = [
      {
        file: "p.ts",
        kind: "role-gate" as const,
        snippet: "if (isAdmin)",
        reason: "fixture: only the role gate is reviewed",
      },
    ];
    expect(unallowedViolations("p.ts", v, allow).map((x) => x.kind)).toEqual([
      "access-rule",
    ]);
  });
});

describe("HANDLER_FILES covers the admin-ui handler files", () => {
  it("lists every admin-ui-*.ts that registers a route", () => {
    const registers = readdirSync(BASE).filter(
      (f) =>
        /^admin-ui-.*\.ts$/.test(f) &&
        !/\.(unit|smoke|integration)\.test\.ts$|\.fixtures\.ts$/.test(f) &&
        /\bapp\.(get|post|put|patch|delete|use)\(/.test(
          readFileSync(join(BASE, f), "utf8"),
        ),
    );
    expect(registers.length).toBeGreaterThan(3);
    for (const f of registers) expect(HANDLER_FILES).toContain(f);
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
