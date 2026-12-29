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
};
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
  "required-scope-argument",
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
      expect(p.kind).toBe("enforce");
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
      expect(p.detector.exclude).toEqual([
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

  const overGrants = (path: string, content: string) => {
    const p = patterns.find(
      (x) => x.id === "shipwright/least-privilege-tokens",
    );
    if (!p) throw new Error("missing least-privilege-tokens");
    return detectForbiddenPattern(p, [{ path, content }]).length;
  };

  it.each([
    [".github/workflows/a.yml", "permissions: write-all"],
    ["src/a.ts", 'const t = { scope: "*" };'],
    ["src/a.ts", 'const t = { scopes: ["*"] };'],
    ["infra/iam/a.tf", 'role = "roles/owner"'],
    ["infra/iam/a.tf", 'role = "roles/editor"'],
    ["infra/iam/a.tf", 'actions = ["*"]'],
    ["k8s/role.yml", '  verbs: ["*"]'],
    ["k8s/role.yml", '  verbs:\n    - "*"'],
    ["infra/iam/a.json", '{ "Action": "*" }'],
    ["src/a.ts", 'const scopes = "repo admin:org";'],
  ])("least-privilege flags %s: %s", (path, content) => {
    expect(overGrants(path, content)).toBe(1);
  });

  it.each([
    [".github/workflows/a.yml", "# permissions: write-all"],
    [".github/workflows/a.yml", "permissions:\n  contents: read"],
    ["infra/iam/a.tf", '# role = "roles/owner"'],
    ["infra/iam/a.tf", 'role = "roles/viewer"'],
    ["src/a.ts", '// scope: "*"'],
    ["src/a.ts", 'type Caller = { scope: "*" | string };'],
    ["src/a.ts", 'if (caller.scope !== "*") throw new Error();'],
    ["k8s/role.yml", '  verbs: ["get", "list"]'],
  ])("least-privilege spares %s: %s", (path, content) => {
    expect(overGrants(path, content)).toBe(0);
  });
});
