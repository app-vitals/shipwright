import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectForbiddenPattern } from "./pattern-detectors.ts";
import { loadPatterns } from "./patterns.ts";

const DEFAULTS = join(import.meta.dir, "..", "references", "patterns");
const PRINCIPLES = join(import.meta.dir, "..", "references", "principles.yml");
/** Security default → the existing principle it enforces. */
const SECURITY: Record<string, { principle: string; type: string }> = {
  "shipwright/default-deny-routes": {
    principle: "authn_authz_boundary",
    type: "route-auth",
  },
  "shipwright/constant-time-secrets": {
    principle: "authn_authz_boundary",
    type: "secret-comparison",
  },
  "shipwright/no-secrets-in-logs": {
    principle: "secrets_in_logs",
    type: "secret-logging",
  },
  "shipwright/least-privilege-tokens": {
    principle: "least_privilege_tokens",
    type: "forbidden-pattern",
  },
  "shipwright/privileged-role-names": {
    principle: "least_privilege_tokens",
    type: "forbidden-pattern",
  },
};
/** Defaults whose hits are candidates for the agent to judge. */
const CANDIDATES = [
  "client-factory",
  "constant-time-secrets",
  "privileged-role-names",
  "role-comparisons",
].map((i) => `shipwright/${i}`);
const IDS = [
  "authz-in-service",
  "client-factory",
  "config-format",
  "constant-time-secrets",
  "default-deny-routes",
  "layering",
  "least-privilege-tokens",
  "no-client-side-filtering",
  "no-secrets-in-logs",
  "privileged-role-names",
  "required-scope-argument",
  "role-comparisons",
].map((i) => `shipwright/${i}`);

describe("default patterns", () => {
  const empty = mkdtempSync(join(tmpdir(), "defaults-"));
  const { patterns } = loadPatterns({ repoRoot: empty, defaultsDir: DEFAULTS });
  rmSync(empty, { recursive: true, force: true });

  it("loads every shipped file with no validation errors", () => {
    expect(readdirSync(DEFAULTS).filter((f) => f.endsWith(".yml")).length).toBe(
      IDS.length,
    );
    expect(patterns.map((p) => p.id).sort()).toEqual(IDS);
  });

  it("gives each default a description, canonical home or detector, route and guard", () => {
    for (const p of patterns) {
      expect(p.kind).toBe(CANDIDATES.includes(p.id) ? "candidate" : "enforce");
      expect(p.description.length).toBeGreaterThan(20);
      expect(p.detector.type).toBeTruthy();
      expect(p.route).toBeTruthy();
      expect(p.applies_when?.length).toBeGreaterThan(0);
    }
    // These have no single implementation to point at.
    const homeless = [
      "config-format",
      "no-client-side-filtering",
      "constant-time-secrets",
      "no-secrets-in-logs",
      "least-privilege-tokens",
      "privileged-role-names",
    ].map((i) => `shipwright/${i}`);
    for (const id of IDS.filter((i) => !i.endsWith("config-format")))
      if (!homeless.includes(id))
        expect(patterns.find((p) => p.id === id)?.canonical_home).toBeTruthy();
  });

  it("states the structured-config rule in config-format", () => {
    const d = patterns.find((p) => p.id === "shipwright/config-format")
      ?.description as string;
    expect(d).toContain(".json or .yml");
    expect(d).toContain("docs/");
  });

  it("links each security default to its principle and detector", () => {
    for (const [id, want] of Object.entries(SECURITY)) {
      const p = patterns.find((x) => x.id === id);
      expect(p?.principle).toBe(want.principle);
      expect(p?.detector.type).toBe(want.type);
      expect(p?.route).toBe("review");
    }
  });

  it("gives every code rule the same test-file excludes", () => {
    // config-format flags config files by path; it reads no code.
    const code = patterns.filter((p) => p.id !== "shipwright/config-format");
    for (const p of code) {
      // privileged-role-names also skips the folders its enforced half reads.
      const exclude = ((p.detector.exclude ?? []) as string[]).filter(
        (g) => g !== "**/{k8s,kubernetes,terraform,infra}/**",
      );
      expect(exclude).toEqual([
        "**/*.{test,spec}.*",
        "**/*.fixtures.*",
        "**/{test,tests,__tests__,__mocks__,test-helpers,test-support,e2e,fixtures}/**",
        "**/dist/**",
      ]);
    }
  });

  it("links only existing judgment-only principles", () => {
    // Linking suppresses an entry's LLM detection, so none may have one.
    const { principles } = Bun.YAML.parse(readFileSync(PRINCIPLES, "utf8")) as {
      principles: { id: string; statement: string; detection?: string }[];
    };
    for (const { principle } of Object.values(SECURITY)) {
      const entry = principles.find((p) => p.id === principle);
      expect(entry?.statement).toContain("Judgment-only");
      expect(entry?.detection).toBeUndefined();
    }
  });

  it("declares the allowlists in config, and says how to change them", () => {
    const get = (id: string) =>
      patterns.find((p) => p.id === `shipwright/${id}`);
    expect(get("default-deny-routes")?.detector.public).toContain(
      "GET /health",
    );
    expect(get("constant-time-secrets")?.detector.allow).toContain(
      "nextPageToken",
    );
    for (const id of Object.keys(SECURITY))
      expect(patterns.find((p) => p.id === id)?.description).toContain(
        "extends",
      );
  });

  const hits = (id: string, path: string, content: string) => {
    const p = patterns.find((x) => x.id === `shipwright/${id}`);
    if (!p) throw new Error(`missing ${id}`);
    return detectForbiddenPattern(p, [{ path, content }]).length;
  };
  const overGrants = (path: string, content: string) =>
    hits("least-privilege-tokens", path, content);
  const roleNames = (path: string, content: string) =>
    hits("privileged-role-names", path, content);

  it.each([
    [".github/workflows/a.yml", "permissions: write-all"],
    ["infra/iam/a.tf", 'role = "roles/owner"'],
    ["infra/iam/a.tf", 'role = "roles/editor"'],
    ["infra/iam/a.tf", 'actions = ["*"]'],
    ["k8s/role.yml", '  verbs: ["*"]'],
    ["k8s/role.yml", '  verbs:\n    - "*"'],
    ["infra/iam/a.json", '{ "Action": "*" }'],
    ["main.tf", 'scopes = ["*"]'],
    // A grant next to a description in one object is still a grant.
    ["infra/iam/a.tf", '{ description = "ci", role = "roles/owner" }'],
    ["k8s/role.yml", '{description: ci, verbs: ["*"]}'],
  ])("least-privilege flags %s: %s", (path, content) => {
    expect(overGrants(path, content)).toBe(1);
    expect(roleNames(path, content)).toBe(0);
  });

  it.each([
    ["src/a.ts", 'const t = { scope: "*" };'],
    ["src/a.ts", 'const t = { scopes: ["*"] };'],
    ["scripts/gen.ts", 'const role = "roles/owner";'],
    ["src/a.ts", 'const scopes = "repo admin:org";'],
    ["src/a.ts", 'const g = { description: "ci", role: "roles/owner" };'],
    // Code assigned to a description key is not descriptive text.
    ["src/a.ts", "  description: grant('roles/owner'),"],
    ["scripts/gen.ts", "description = `${prefix} roles/editor`"],
  ])(
    "app code is a privileged-role-names candidate %s: %s",
    (path, content) => {
      expect(roleNames(path, content)).toBe(1);
      expect(overGrants(path, content)).toBe(0);
    },
  );

  it.each([
    [".github/workflows/a.yml", "# permissions: write-all"],
    [".github/workflows/a.yml", "permissions:\n  contents: read"],
    ["infra/iam/a.tf", '# role = "roles/owner"'],
    ["infra/iam/a.tf", 'role = "roles/viewer"'],
    ["k8s/role.yml", '  verbs: ["get", "list"]'],
    // A role named only in descriptive text.
    ["infra/iam/a.tf", '  description = "Never grant roles/owner here"'],
    ["infra/iam/a.tf", '  error_message = "roles/owner is not allowed."'],
    ["k8s/role.yml", "  description: Don't grant roles/owner"],
    ["infra/iam/a.json", '  "description": "No roles/editor",'],
    ["charts/a/values.yaml", "- description: 'no roles/owner'"],
  ])("least-privilege spares %s: %s", (path, content) => {
    expect(overGrants(path, content)).toBe(0);
  });

  it.each([
    ["src/a.ts", '// scope: "*"'],
    ["src/a.ts", 'type Caller = { scope: "*" | string };'],
    ["src/a.ts", 'if (caller.scope !== "*") throw new Error();'],
    ["src/a.ts", '  description: "Never grant roles/owner",'],
  ])("privileged-role-names spares %s: %s", (path, content) => {
    expect(roleNames(path, content)).toBe(0);
  });

  const roleCompare = (id: string, content: string) =>
    hits(id, "src/routes/a.ts", content);

  it("moves role comparisons out of authz-in-service into role-comparisons", () => {
    const compare = 'if (user.role === "admin") {}';
    const helper = "if (isAdmin(user)) {}";
    expect(roleCompare("role-comparisons", compare)).toBe(1);
    expect(roleCompare("authz-in-service", compare)).toBe(0);
    expect(roleCompare("authz-in-service", helper)).toBe(1);
    expect(roleCompare("role-comparisons", helper)).toBe(0);
    const rc = patterns.find((p) => p.id === "shipwright/role-comparisons");
    const az = patterns.find((p) => p.id === "shipwright/authz-in-service");
    expect(rc?.paths).toEqual(az?.paths as string[]);
    expect(rc?.applies_when).toEqual(az?.applies_when as string[]);
    expect(rc?.detector.exclude).toContain("**/*.{test,spec}.*");
  });

  it("keeps the two least-privilege halves matching the same text", () => {
    const [enforced, candidate] = [
      "least-privilege-tokens",
      "privileged-role-names",
    ].map((id) => patterns.find((p) => p.id === `shipwright/${id}`)?.detector);
    expect(candidate?.exclude).toEqual([
      ...((enforced?.exclude ?? []) as string[]),
      "**/{k8s,kubernetes,terraform,infra}/**",
    ]);
    expect({ ...candidate, exclude: [] }).toEqual({
      ...(enforced as NonNullable<typeof enforced>),
      exclude: [],
    });
  });

  it("enforces grants written as infrastructure code", () => {
    const lp = patterns.find(
      (p) => p.id === "shipwright/least-privilege-tokens",
    );
    expect(lp?.paths).toContain(
      "**/{k8s,kubernetes,terraform,infra}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
    );
  });

  it("keeps applies_when for both least-privilege halves as wide as before", () => {
    const before = [
      ".github/workflows/*.{yml,yaml}",
      "**/{routes,handlers,middleware,services}/**/*.{ts,js,mjs}",
      "**/{k8s,kubernetes,terraform}/**",
      "**/*.tf",
    ];
    for (const id of ["least-privilege-tokens", "privileged-role-names"])
      expect(
        patterns.find((p) => p.id === `shipwright/${id}`)?.applies_when,
      ).toEqual(before);
  });
});
