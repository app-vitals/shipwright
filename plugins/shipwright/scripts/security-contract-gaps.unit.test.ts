import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseSecurityContract } from "./security-contract.ts";
import {
  assessContract,
  generateStarterContract,
  RULE_INCOMPLETE,
  RULE_MISSING,
} from "./security-contract-gaps.ts";

const dirs: string[] = [];
function repo(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "sec-gaps-"));
  dirs.push(d);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  return d;
}
afterEach(() => {
  while (dirs.length)
    rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const ROUTES = {
  "src/routes/users.ts":
    "app.get('/u', (req) => { const t = req.headers.authorization; })",
};

describe("assessContract", () => {
  it("yields exactly one missing finding with a starter when there is no contract", () => {
    const a = assessContract(repo(ROUTES));
    expect(a.status).toBe("none");
    expect(a.usingDefaults).toBe(true);
    expect(a.findings.map((f) => f.rule)).toEqual([RULE_MISSING]);
    expect(a.findings[0].severity).toBe("low");
    expect(a.findings[0].starter).toContain("src/routes/**/*.ts");
    expect(a.skippedChecks).toEqual([]);
  });

  it("reports an incomplete contract naming the key and the check it limits", () => {
    const a = assessContract(
      repo({
        ".shipwright/security.yml":
          "version: 1\nauth:\n  route_sources: ['src/**/*.ts']\n",
      }),
    );
    expect(a.usingDefaults).toBe(false);
    expect(a.findings).toHaveLength(1);
    const f = a.findings[0];
    expect(f.rule).toBe(RULE_INCOMPLETE);
    expect(f.route).toBe("review");
    expect(f.missingKeys).toEqual([
      {
        key: "auth.public_routes",
        limits: "access-control review (public-route exemptions)",
      },
    ]);
    expect(a.skippedChecks).toEqual([
      "access-control review (public-route exemptions)",
    ]);
  });

  it("reports both keys and both skipped checks for a bare version: 1 contract", () => {
    const a = assessContract(
      repo({ ".shipwright/security.yml": "version: 1\n" }),
    );
    expect(a.status).toBe("valid");
    expect(a.findings).toHaveLength(1);
    expect(a.findings[0].rule).toBe(RULE_INCOMPLETE);
    expect(a.findings[0].missingKeys?.map((m) => m.key)).toEqual([
      "auth.public_routes",
      "auth.route_sources",
    ]);
    expect(a.skippedChecks).toEqual([
      "access-control review (public-route exemptions)",
      "access-control review (route enumeration)",
    ]);
  });

  it("reports only route_sources when public_routes is declared", () => {
    const a = assessContract(
      repo({
        ".shipwright/security.yml":
          "version: 1\nauth:\n  public_routes:\n    - path: /health\n      reason: liveness probe\n",
      }),
    );
    expect(a.findings[0].missingKeys?.map((m) => m.key)).toEqual([
      "auth.route_sources",
    ]);
    expect(a.skippedChecks).toEqual([
      "access-control review (route enumeration)",
    ]);
  });

  it("emits no finding for a complete contract", () => {
    const a = assessContract(
      repo({
        ".shipwright/security.yml":
          "version: 1\nauth:\n  public_routes:\n    - {path: /h, reason: probe}\n  route_sources: ['a/**']\n",
      }),
    );
    expect(a.findings).toEqual([]);
    expect(a.skippedChecks).toEqual([]);
  });

  it("reports an invalid contract and treats it as no contract without throwing", () => {
    const a = assessContract(
      repo({ ".shipwright/security.yml": "auth: {}\n", ...ROUTES }),
    );
    expect(a.status).toBe("invalid");
    expect(a.usingDefaults).toBe(true);
    expect(a.errors.join()).toContain("version: required");
    expect(a.findings.map((f) => f.rule)).toEqual([RULE_MISSING]);
    expect(a.findings[0].description).toContain("invalid");
  });
});

describe("generateStarterContract", () => {
  it("proposes route sources and the apparent auth mechanism, and is a valid contract", () => {
    const text = generateStarterContract(repo(ROUTES));
    expect(text).toContain("bearer token");
    const c = parseSecurityContract(text);
    expect(c.auth?.route_sources).toEqual(["src/routes/**/*.ts"]);
  });

  it("ignores test files and node_modules, and degrades with no routes", () => {
    const text = generateStarterContract(
      repo({
        "src/routes/a.test.ts": "x",
        "node_modules/pkg/routes/b.ts": "x",
      }),
    );
    expect(text).toContain("fill in auth.route_sources");
    expect(parseSecurityContract(text).auth?.route_sources).toEqual([]);
  });
});
