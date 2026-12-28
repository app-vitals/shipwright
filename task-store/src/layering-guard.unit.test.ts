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
  ACCOUNT_ID_ALLOWLIST,
  FORBIDDEN_ERROR_ALLOWLIST,
  SYSTEM_PRINCIPAL_ALLOWED_FILES,
  SYSTEM_PRINCIPAL_ALLOWLIST,
  scanRequestPathSource,
  scanRouteSource,
  scanServiceSource,
  staleAccountIdAllowances,
  unallowedRequestPathViolations,
  unallowedViolations,
} from "./layering-guard.ts";

const SRC_DIR = import.meta.dir;
const ROUTES_DIR = join(import.meta.dir, "routes");
const TEST_FILE = /\.(unit|integration|smoke|content)\.test\.ts$/;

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

describe("scanRouteSource fixtures: accountId stamping or resolution in a route", () => {
  const kinds = (src: string) => scanRouteSource(src).map((v) => v.kind);

  it("flags a resolver call, a local accountId binding, and assignment/delete on a record", () => {
    expect(
      kinds(`const x = resolveWriteAccountId(c, body.accountId);`),
    ).toEqual(["account-id"]);
    expect(
      kinds(`svc.list(p, { accountId: resolveAccountScope(c) });`),
    ).toEqual(["account-id"]);
    expect(kinds(`const accountId = lookup(repo);`)).toEqual(["account-id"]);
    expect(kinds(`for (const t of tasks) t.accountId = id;`)).toEqual([
      "account-id",
    ]);
    expect(kinds(`delete body.accountId;`)).toEqual(["account-id"]);
  });

  it("flags reading the account off the context or query string", () => {
    expect(kinds(`if (c.get("accountId") !== null) f();`)).toEqual([
      "account-id",
    ]);
    expect(
      kinds(`svc.get(p, { accountId: c.req.query("accountId") });`),
    ).toEqual(["account-id"]);
  });

  it("reports one violation per line, with its line number", () => {
    const v = scanRouteSource(
      `const a = 1;\nconst accountId = resolveWriteAccountId(c, body.accountId);\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([["account-id", 2]]);
  });

  it("ignores prose in comments and strings, and a service call with the Principal alone", () => {
    expect(
      kinds(
        `// accountId is stamped by the service\nconst d = "pass ?accountId= to narrow";\nreturn c.json(await svc.list(principalFromContext(c), q));\n`,
      ),
    ).toEqual([]);
  });

  it("an allowlist entry excuses exactly one occurrence", () => {
    const src = `const a = resolveWriteAccountId(c);\nconst b = resolveWriteAccountId(c);\n`;
    const allow = [
      { file: "x.ts", snippet: "resolveWriteAccountId(c)", reason: "fixture" },
    ];
    const v = scanRouteSource(src);
    expect(unallowedViolations("x.ts", v, [], allow).length).toBe(1);
    expect(unallowedViolations("y.ts", v, [], allow).length).toBe(2);
    expect(
      unallowedViolations("x.ts", v, [], [...allow, ...allow]).length,
    ).toBe(0);
  });

  it("staleAccountIdAllowances reports an entry with no remaining occurrence", () => {
    const v = scanRouteSource(`const a = resolveWriteAccountId(c);\n`);
    const entry = {
      file: "x.ts",
      snippet: "resolveWriteAccountId(c)",
      reason: "fixture",
    };
    expect(staleAccountIdAllowances("x.ts", v, [entry])).toEqual([]);
    expect(staleAccountIdAllowances("x.ts", v, [entry, entry])).toEqual([
      entry,
    ]);
  });
});

describe("scanServiceSource fixtures: optional principal parameter", () => {
  it("flags `principal?:`, a nullable principal, and a defaulted principal", () => {
    expect(
      scanServiceSource(`async list(principal?: Principal) {}`).map(
        (v) => v.kind,
      ),
    ).toEqual(["optional-principal"]);
    expect(
      scanServiceSource(`async list(principal: Principal | undefined) {}`)
        .length,
    ).toBe(1);
    expect(
      scanServiceSource(`async list(principal: Principal | null) {}`).length,
    ).toBe(1);
    expect(
      scanServiceSource(`async list(principal: Principal = SYSTEM) {}`).length,
    ).toBe(1);
  });

  it("flags an optional principal in a later position and reports its line", () => {
    const v = scanServiceSource(
      `class S {\n  async get(id: string, principal?: Principal) {}\n}\n`,
    );
    expect(v.map((x) => x.line)).toEqual([2]);
  });

  it("allows a required principal, optional chaining on a record, and prose", () => {
    expect(
      scanServiceSource(
        `async list(principal: Principal) {}\nconst id = principal?.id;\n// principal?: Principal is not allowed\nconst s = "principal?: x";\n`,
      ),
    ).toEqual([]);
  });
});

describe("scanRequestPathSource fixtures: SYSTEM_PRINCIPAL in request-path code", () => {
  it("flags an import and a use", () => {
    const v = scanRequestPathSource(
      `import { SYSTEM_PRINCIPAL } from "../access-policy.ts";\nawait svc.list(SYSTEM_PRINCIPAL);\n`,
    );
    expect(v.map((x) => [x.kind, x.line])).toEqual([
      ["system-principal", 1],
      ["system-principal", 2],
    ]);
  });

  it("ignores comments and strings", () => {
    expect(
      scanRequestPathSource(
        `// callers pass SYSTEM_PRINCIPAL\nconst s = "SYSTEM_PRINCIPAL";\n`,
      ),
    ).toEqual([]);
  });

  it("allowed files (reapers, access-policy) pass; any other file fails", () => {
    const v = scanRequestPathSource(`svc.reap(SYSTEM_PRINCIPAL);`);
    expect(
      unallowedRequestPathViolations("stale-claim-reaper.ts", v).length,
    ).toBe(0);
    expect(unallowedRequestPathViolations("access-policy.ts", v).length).toBe(
      0,
    );
    expect(unallowedRequestPathViolations("task-service.ts", v).length).toBe(1);
    expect(unallowedRequestPathViolations("routes/tasks.ts", v).length).toBe(1);
  });

  it("an allowlist entry excuses exactly one occurrence", () => {
    const v = scanRequestPathSource(
      `a(SYSTEM_PRINCIPAL);\nb(SYSTEM_PRINCIPAL);\n`,
    );
    const allow = [{ file: "x.ts", snippet: "a(SYSTEM", reason: "fixture" }];
    expect(unallowedRequestPathViolations("x.ts", v, allow).length).toBe(1);
  });
});

describe("account, principal and system-principal rules (real tree)", () => {
  const routeFiles = readdirSync(ROUTES_DIR).filter(
    (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
  );
  const srcFiles = readdirSync(SRC_DIR).filter(
    (f) => f.endsWith(".ts") && !TEST_FILE.test(f),
  );

  it("no route stamps or resolves accountId beyond the reviewed allowlist, and no entry is stale", () => {
    for (const file of routeFiles) {
      const v = scanRouteSource(readFileSync(join(ROUTES_DIR, file), "utf8"));
      expect(
        unallowedViolations(file, v).filter((x) => x.kind === "account-id"),
      ).toEqual([]);
      expect(staleAccountIdAllowances(file, v)).toEqual([]);
    }
    for (const a of ACCOUNT_ID_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      expect(routeFiles).toContain(a.file);
    }
  });

  it("no service takes an optional principal", () => {
    const services = srcFiles.filter((f) => f.endsWith("-service.ts"));
    expect(services.length).toBeGreaterThan(10);
    for (const file of services) {
      expect(
        scanServiceSource(readFileSync(join(SRC_DIR, file), "utf8")),
      ).toEqual([]);
    }
  });

  it("SYSTEM_PRINCIPAL stays out of request-path code (routes, services, auth, app)", () => {
    const files = [
      ...srcFiles.map((f) => [f, join(SRC_DIR, f)] as const),
      ...routeFiles.map((f) => [`routes/${f}`, join(ROUTES_DIR, f)] as const),
    ];
    for (const [name, path] of files) {
      const v = scanRequestPathSource(readFileSync(path, "utf8"));
      expect(unallowedRequestPathViolations(name, v)).toEqual([]);
    }
  });

  it("the system-principal allowances name existing files, still occur, and carry a reason", () => {
    for (const f of SYSTEM_PRINCIPAL_ALLOWED_FILES) {
      expect(srcFiles).toContain(f);
    }
    for (const a of SYSTEM_PRINCIPAL_ALLOWLIST) {
      expect(a.reason.length).toBeGreaterThan(20);
      const path = a.file.startsWith("routes/")
        ? join(ROUTES_DIR, a.file.slice(7))
        : join(SRC_DIR, a.file);
      expect(
        scanRequestPathSource(readFileSync(path, "utf8")).some((v) =>
          v.snippet.includes(a.snippet),
        ),
      ).toBe(true);
    }
  });
});
