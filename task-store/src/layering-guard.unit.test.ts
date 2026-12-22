/**
 * task-store/src/layering-guard.unit.test.ts
 *
 * Guard for the "Layering rule" in docs/architecture.md: route handlers are
 * thin adapters, so a route file must not (a) take a value import of the
 * Prisma client or (b) throw `ForbiddenError` itself (access rules belong in
 * services). The scanner is structural (parsed import specifiers and a
 * `new ForbiddenError` token on comment-stripped source), not a text grep, and
 * the current tree is held to an explicit, reviewed allowlist.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FORBIDDEN_ERROR_ALLOWLIST,
  scanRouteSource,
  unallowedViolations,
} from "./layering-guard.ts";

const ROUTES_DIR = join(import.meta.dir, "routes");

describe("scanRouteSource fixtures: violations are detected", () => {
  it("flags a value import of the client module", () => {
    const v = scanRouteSource(
      `import { getPrisma } from "../prisma-client.ts";\n`,
    );
    expect(v.map((x) => x.kind)).toEqual(["prisma-client-import"]);
    expect(v[0]?.line).toBe(1);
  });

  it("flags @prisma/client value imports, including namespace and default forms", () => {
    expect(
      scanRouteSource(`import { PrismaClient } from "@prisma/client";`).length,
    ).toBe(1);
    expect(scanRouteSource(`import * as P from "@prisma/client";`).length).toBe(
      1,
    );
    expect(scanRouteSource(`import P from "@prisma/client";`).length).toBe(1);
  });

  it("flags PrismaClient imported by value from the package index", () => {
    const v = scanRouteSource(
      `import { PrismaClient, PrOrigin } from "../index.ts";`,
    );
    expect(v.map((x) => x.kind)).toEqual(["prisma-client-import"]);
  });

  it("flags a multi-line value import and a dynamic import", () => {
    expect(
      scanRouteSource(`import {\n  getPrisma,\n} from "../prisma-client";\n`)
        .length,
    ).toBe(1);
    expect(
      scanRouteSource(`const m = await import("../prisma-client.ts");`).length,
    ).toBe(1);
  });

  it("flags a mixed import whose non-type specifier is the client", () => {
    const v = scanRouteSource(
      `import { type PrismaClient, getPrisma } from "../prisma-client.ts";`,
    );
    expect(v.length).toBe(1);
  });

  it("flags throwing ForbiddenError directly", () => {
    const v = scanRouteSource(
      `import { ForbiddenError } from "../errors.ts";\nfunction f() {\n  throw new ForbiddenError("no");\n}\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["forbidden-error", 3]]);
  });
});

describe("scanRouteSource fixtures: compliant source passes", () => {
  it("allows type-only imports from the client or index", () => {
    expect(
      scanRouteSource(
        `import type { Prisma } from "../index.ts";\nimport type { PrismaClient } from "../prisma-client.ts";\nimport { type PrismaClient as C } from "@prisma/client";\n`,
      ),
    ).toEqual([]);
  });

  it("allows non-client runtime values from the index (Prisma metadata, enums)", () => {
    expect(
      scanRouteSource(
        `import { Prisma, PrOrigin, PrPhase } from "../index.ts";`,
      ),
    ).toEqual([]);
  });

  it("allows other error classes and ForbiddenError mentioned only in comments or strings", () => {
    expect(
      scanRouteSource(
        `import { BadRequestError } from "../errors.ts";\n// throw new ForbiddenError("x") belongs in a service\n/* new ForbiddenError() */\nthrow new BadRequestError("bad");\n`,
      ),
    ).toEqual([]);
  });

  it("does not treat catching or importing ForbiddenError as throwing it", () => {
    expect(
      scanRouteSource(
        `import { ForbiddenError } from "../errors.ts";\nif (e instanceof ForbiddenError) return c.json({}, 403);\n`,
      ),
    ).toEqual([]);
  });
});

describe("route handlers obey the layering rule (real tree)", () => {
  const files = readdirSync(ROUTES_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );

  it("finds route files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  for (const file of files) {
    it(`routes/${file}`, () => {
      const src = readFileSync(join(ROUTES_DIR, file), "utf8");
      const violations = scanRouteSource(src);
      const unexpected = unallowedViolations(file, violations);
      expect(unexpected).toEqual([]);
    });
  }

  it("every allowlist entry names an existing route that still has that occurrence, with a reason", () => {
    for (const a of FORBIDDEN_ERROR_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(files).toContain(a.file);
      const src = readFileSync(join(ROUTES_DIR, a.file), "utf8");
      expect(
        scanRouteSource(src).some(
          (v) => v.kind === "forbidden-error" && v.snippet.includes(a.snippet),
        ),
      ).toBe(true);
    }
  });
});

describe("unallowedViolations is per occurrence, not per file", () => {
  const src = `function a() {\n  throw new ForbiddenError("legacy rule");\n}\nfunction b() {\n  throw new ForbiddenError("new rule");\n}\n`;
  const allow = [
    {
      file: "tasks.ts",
      snippet: "legacy rule",
      reason: "fixture: one reviewed occurrence only",
    },
  ];

  it("a new ForbiddenError in an allowlisted file still fails", () => {
    const left = unallowedViolations("tasks.ts", scanRouteSource(src), allow);
    expect(left.map((v) => [v.kind, v.line])).toEqual([["forbidden-error", 5]]);
  });

  it("the same throw in a file with no entry fails", () => {
    expect(
      unallowedViolations("prs.ts", scanRouteSource(src), allow).length,
    ).toBe(2);
  });

  it("an allowlist entry never excuses a Prisma client import", () => {
    const v = scanRouteSource(
      `import { getPrisma } from "../prisma-client.ts";`,
    );
    expect(unallowedViolations("tasks.ts", v, allow).length).toBe(1);
  });

  it("the real allowlist is empty: no route may throw ForbiddenError", () => {
    expect(FORBIDDEN_ERROR_ALLOWLIST).toEqual([]);
  });
});
