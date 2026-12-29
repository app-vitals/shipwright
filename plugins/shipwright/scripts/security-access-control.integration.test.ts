import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assessContract } from "./security-contract-gaps.ts";
import {
  customRuleFinding,
  extractRouteCandidates,
  isDeclaredPublic,
  normaliseRoutePath,
  RULE_SWEEP_MISSING,
  RULE_UNDECLARED,
  reviewAccessControl,
  sweepCoveredModules,
  undeclaredRouteFinding,
  verifyRouteClaim,
} from "./security-access-control.ts";

// Generic fixture repos: framework-neutral names only.
const dirs: string[] = [];
function repo(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "sec-ac-"));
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

const ROUTES = `
router.get("/items", requireAuth, listItems);
router.get("/status", getStatus);
`;

const contract = (extra = "", publicRoutes = "") =>
  `version: 1
auth:
  model: bearer token checked by shared middleware
  default_policy: deny
  route_sources:
    - "src/routes/**/*.ts"
${publicRoutes}${extra}`;

describe("undeclared route", () => {
  it("is claimable and verified when the route is neither covered nor public", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(),
    });
    const review = reviewAccessControl(d);
    expect(review.candidates.map((c) => c.path)).toContain("/status");
    const claim = { file: "src/routes/items.ts", route: "/status", line: 3 };
    expect(verifyRouteClaim(d, claim).ok).toBe(true);
    const f = undeclaredRouteFinding(
      review,
      claim,
      "no auth middleware on handler",
    );
    expect(f.rule).toBe(RULE_UNDECLARED);
    expect(f.class).toBe("access-control-gap");
    expect(f.fixOptions.length).toBeGreaterThan(0);
    expect(f.recommended).toBe("add-missing-check");
    expect(f.routedAs).toBe("review");
  });

  it("is dropped by verification once the route is listed in public_routes", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(
        "",
        "  public_routes:\n    - path: /status\n      reason: Liveness probe, no data\n",
      ),
    });
    const v = verifyRouteClaim(d, {
      file: "src/routes/items.ts",
      route: "/status",
    });
    expect(v.ok).toBe(false);
    expect(v.reason).toContain("public");
  });

  it("rejects claims for a missing file, an undeclared route or a wrong line", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(),
    });
    expect(
      verifyRouteClaim(d, { file: "src/other.ts", route: "/status" }).ok,
    ).toBe(false);
    expect(
      verifyRouteClaim(d, { file: "src/routes/items.ts", route: "/nope" }).ok,
    ).toBe(false);
    expect(
      verifyRouteClaim(d, {
        file: "src/routes/items.ts",
        route: "/status",
        line: 99,
      }).ok,
    ).toBe(false);
  });
});

describe("sweep coverage", () => {
  const sweep = '  sweep_tests:\n    - "test/**/auth-sweep.test.ts"\n';

  it("flags a route module with no sweep test beside it", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(sweep),
    });
    const r = reviewAccessControl(d);
    const f = r.findings.filter((x) => x.rule === RULE_SWEEP_MISSING);
    expect(f).toHaveLength(1);
    expect(f[0]?.file).toBe("src/routes/items.ts");
    expect(f[0]?.fixOptions.length).toBeGreaterThan(0);
    expect(r.sweepAdoptionProposal).toBeNull();
  });

  it("records nothing when the sweep test names the module", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      "test/auth-sweep.test.ts": "import './../src/routes/items';",
      ".shipwright/security.yml": contract(sweep),
    });
    expect(
      reviewAccessControl(d).findings.filter(
        (x) => x.rule === RULE_SWEEP_MISSING,
      ),
    ).toEqual([]);
  });

  it("treats a sweep test in the same directory as covering only that directory's modules", () => {
    const d = repo({
      "src/routes/a.ts": ROUTES,
      "src/other/b.ts": ROUTES,
      "src/routes/auth-sweep.test.ts": "// enumerates every route\n",
      ".shipwright/security.yml": contract(
        '  sweep_tests:\n    - "src/**/auth-sweep.test.ts"\n',
      ).replace('"src/routes/**/*.ts"', '"src/**/*.ts"'),
    });
    const r = reviewAccessControl(d);
    expect(r.routeFiles).toEqual(["src/other/b.ts", "src/routes/a.ts"]);
    expect(
      r.findings
        .filter((x) => x.rule === RULE_SWEEP_MISSING)
        .map((x) => x.file),
    ).toEqual(["src/other/b.ts"]);
  });

  it("keeps same-named modules distinct: one import covers only the module it names", () => {
    const d = repo({
      "src/routes/accounts/index.ts": ROUTES,
      "src/routes/billing/index.ts": ROUTES,
      "src/routes/billing/route.ts": ROUTES,
      "test/auth-sweep.test.ts":
        "import '../src/routes/accounts';\n// every route is enumerated\n",
      ".shipwright/security.yml": contract(sweep),
    });
    expect(
      reviewAccessControl(d)
        .findings.filter((x) => x.rule === RULE_SWEEP_MISSING)
        .map((x) => x.file),
    ).toEqual(["src/routes/billing/index.ts", "src/routes/billing/route.ts"]);
  });

  it("proposes adopting a sweep test when the contract lists none", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(),
    });
    const r = reviewAccessControl(d);
    expect(r.findings.filter((x) => x.rule === RULE_SWEEP_MISSING)).toEqual([]);
    expect(r.sweepAdoptionProposal?.id).toBe("adopt-auth-sweep-test");
  });
});

describe("sweepCoveredModules", () => {
  const sweep = '  sweep_tests:\n    - "test/**/auth-sweep.test.ts"\n';
  const modules = ["app.ts", "src/routes/admin.ts", "src/routes/items.ts"];
  const files = {
    "app.ts": ROUTES,
    "src/routes/admin.ts": ROUTES,
    "src/routes/items.ts": ROUTES,
    "test/auth-sweep.test.ts":
      "import '../src/routes/items';\nconst app = buildApp();\n",
  };

  it("returns only the modules a declared sweep covers", () => {
    const d = repo({ ...files, ".shipwright/security.yml": contract(sweep) });
    expect([...sweepCoveredModules(d, modules)]).toEqual([
      "src/routes/items.ts",
    ]);
  });

  it("covers nothing with no contract, an invalid one or no sweep_tests", () => {
    const contracts: Record<string, string>[] = [
      {},
      {
        ".shipwright/security.yml": contract(sweep).replace("version: 1\n", ""),
      },
      { ".shipwright/security.yml": contract() },
      { ".shipwright/security.yml": contract("  sweep_tests: []\n") },
    ];
    for (const c of contracts)
      expect(sweepCoveredModules(repo({ ...files, ...c }), modules).size).toBe(
        0,
      );
  });
});

describe("custom rules and public routes", () => {
  it("turns an access-control custom rule into a review prompt, ignoring others", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(
        `custom_rules:
  - id: owner-only-writes
    description: Write endpoints must check that the caller owns the resource
  - id: no-raw-sql
    description: Queries go through the query builder
`,
      ),
    });
    const r = reviewAccessControl(d);
    expect(r.customRulePrompts.map((p) => p.id)).toEqual(["owner-only-writes"]);
    expect(r.customRulePrompts[0]?.prompt).toContain(
      "caller owns the resource",
    );
    expect(r.customRulePrompts[0]?.severity).toBe("high");
    const f = customRuleFinding(
      r.customRulePrompts[0] as (typeof r.customRulePrompts)[number],
      "src/routes/items.ts",
      "delete handler skips the ownership check",
      "/items",
    );
    expect(f.rule).toBe("access-control-custom-rule");
    expect(f.routedAs).toBe("review");
    expect(f.evidence).toContain("owner-only-writes");
    expect(f.fixOptions.length).toBeGreaterThan(0);
  });

  it("leaves a blank public-route reason to the invalid-contract finding", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(
        "",
        '  public_routes:\n    - path: /status\n      reason: "  "\n',
      ),
    });
    const r = reviewAccessControl(d);
    // Schema validation rejects the blank reason, so the contract is treated as absent.
    expect(r.contractStatus).toBe("invalid");
    expect(r.publicRoutes).toEqual([]);
    expect(r.findings).toEqual([]);
    const a = assessContract(d);
    expect(a.status).toBe("invalid");
    expect(a.findings.map((f) => f.rule)).toEqual([
      "posture-security-contract-missing",
    ]);
    expect(a.findings[0]?.description).toContain(
      "auth.public_routes[0].reason",
    );
  });
});

describe("severity and defaults", () => {
  it("is high with a contract declaring the auth model", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(),
    });
    const r = reviewAccessControl(d);
    expect(r.defaultsOnly).toBe(false);
    expect(r.severity).toBe("high");
  });

  it("is medium with no contract, deny by default, and the missing-contract finding is also recorded", () => {
    const d = repo({ "src/routes/items.ts": ROUTES });
    const r = reviewAccessControl(d);
    expect(r.contractStatus).toBe("none");
    expect(r.defaultsOnly).toBe(true);
    expect(r.severity).toBe("medium");
    expect(r.defaultPolicy).toBe("deny");
    expect(r.candidates.map((c) => c.path)).toContain("/status");
    const claim = { file: "src/routes/items.ts", route: "/status" };
    expect(verifyRouteClaim(d, claim).ok).toBe(true);
    expect(undeclaredRouteFinding(r, claim, "e").severity).toBe("medium");
    expect(assessContract(d).findings.map((f) => f.rule)).toEqual([
      "posture-security-contract-missing",
    ]);
  });

  it("is medium when the contract declares no auth model", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml":
        "version: 1\nauth:\n  route_sources: ['src/routes/**/*.ts']\n",
    });
    expect(reviewAccessControl(d).severity).toBe("medium");
  });
});

describe("generic fixture repo (no project code or conventions)", () => {
  it("runs end to end on a decorator-style, differently laid out repo", () => {
    const d = repo({
      "app/handlers/accounts.py": `@app.route("/accounts")\ndef accounts():\n    return []\n`,
      ".shipwright/security.yml": `version: 1
auth:
  model: session cookie
  route_sources:
    - "app/handlers/*.py"
  sweep_tests:
    - "tests/test_auth_sweep.py"
`,
    });
    const r = reviewAccessControl(d);
    expect(r.routeFiles).toEqual(["app/handlers/accounts.py"]);
    expect(r.candidates.map((c) => c.path)).toEqual(["/accounts"]);
    expect(r.findings.map((f) => f.rule)).toEqual([RULE_SWEEP_MISSING]);
    expect(
      verifyRouteClaim(d, {
        file: "app/handlers/accounts.py",
        route: "/accounts",
      }).ok,
    ).toBe(true);
  });
});

describe("--verify CLI", () => {
  const SCRIPT = join(import.meta.dir, "security-access-control.ts");
  const verify = (d: string, ...args: string[]) =>
    Bun.spawnSync(["bun", SCRIPT, "--verify", d, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

  it("exits 0 for a verified claim and 1 for a rejected one", () => {
    const d = repo({
      "src/routes/items.ts": ROUTES,
      ".shipwright/security.yml": contract(
        "",
        "  public_routes:\n    - path: /health\n      reason: Liveness probe, no data\n",
      ),
    });
    const ok = verify(d, "src/routes/items.ts", "/status", "3");
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.toString()).ok).toBe(true);

    const wrongLine = verify(d, "src/routes/items.ts", "/status", "99");
    expect(wrongLine.exitCode).toBe(1);
    expect(JSON.parse(wrongLine.stdout.toString()).ok).toBe(false);

    expect(verify(d, "src/other.ts", "/status").exitCode).toBe(1);
  });
});

describe("route helpers", () => {
  it("extracts method and path across styles", () => {
    const c = extractRouteCandidates(
      "f.ts",
      `app.post('/a/:id', h)\n@Get("/b")\nfoo.get(variable)\n`,
    );
    expect(c.map((x) => [x.method, x.path])).toEqual([
      ["POST", "/a/:id"],
      ["GET", "/b"],
    ]);
  });

  it("normalises params and matches prefix public routes", () => {
    expect(normaliseRoutePath("/u/{id}/")).toBe(normaliseRoutePath("/u/:uid"));
    expect(isDeclaredPublic("/docs/a/b", [{ path: "/docs/**" }])).toBe(true);
    expect(isDeclaredPublic("/private", [{ path: "/docs/**" }])).toBe(false);
    expect(isDeclaredPublic("/health/", [{ path: "/health" }])).toBe(true);
  });
});
