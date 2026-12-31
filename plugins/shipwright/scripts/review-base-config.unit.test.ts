import { describe, expect, it } from "bun:test";
import * as yaml from "js-yaml";
import { PLUGIN_DEFAULT } from "./principles.ts";
import { buildBaseConfig } from "./review-base-config.ts";

const build = (
  base: Record<string, string>,
  changedFiles: string[] = [],
  legacyDir?: string,
) =>
  buildBaseConfig({
    baseRef: "origin/main",
    changedFiles,
    principlesDefault: PLUGIN_DEFAULT,
    legacyDir,
    readBase: (p) => base[p] ?? null,
  });
const ids = (text: string) =>
  (yaml.load(text) as { principles: { id: string }[] }).principles.map(
    (p) => p.id,
  );

const CONTRACT = `version: 1
auth:
  model: bearer token
  public_routes:
    - path: /status
      reason: probe
`;

describe("buildBaseConfig — principles", () => {
  it("resolves the default list when the base has no override", () => {
    const c = build({});
    expect(ids(c.principles)).toContain("authn_authz_boundary");
    expect(c.principles).toContain("origin/main");
  });
  it("applies the base branch's override", () => {
    const c = build({
      ".shipwright/principles.yml":
        "principles:\n  - id: secrets_in_logs\n    disabled: handled elsewhere\n",
    });
    expect(ids(c.principles)).not.toContain("secrets_in_logs");
    expect(c.principles).toContain("handled elsewhere");
  });
  it("reads the deprecated location on the base branch", () => {
    const c = build(
      {
        ".codex/shipwright/principles.md":
          "### `only_one`\n\n**Domain:** security\n**Severity:** high\n\nText.\n",
      },
      [],
      ".codex/shipwright",
    );
    expect(ids(c.principles)).toEqual(["only_one"]);
  });
  it("falls back to the full default list when the base override is invalid", () => {
    const c = build({ ".shipwright/principles.yml": "principles: [" });
    expect(ids(c.principles)).toContain("authn_authz_boundary");
    expect(c.principles).toMatch(/invalid/i);
  });
});

describe("buildBaseConfig — plugin default", () => {
  const withDefault = (principlesDefault: string, base = {}) =>
    buildBaseConfig({
      baseRef: "origin/main",
      changedFiles: [],
      principlesDefault,
      readBase: (p) => (base as Record<string, string>)[p] ?? null,
    });
  it("throws when the default does not exist, with or without an override", () => {
    const missing = "/nonexistent/principles.yml";
    expect(() => withDefault(missing)).toThrow(missing);
    expect(() =>
      withDefault(missing, { ".shipwright/principles.yml": "principles: [" }),
    ).toThrow(missing);
  });
  it("throws when the default yields no principles", () => {
    // Read as markdown, a file with no principle entries parses to none.
    expect(() => withDefault(import.meta.path)).toThrow("has no principles");
  });
});

describe("buildBaseConfig — security context", () => {
  it("carries the base contract and SECURITY.md", () => {
    const c = build({
      ".shipwright/security.yml": CONTRACT,
      "SECURITY.md": "## Security model\nTokens everywhere.",
    });
    expect(c.securityContext).toContain("path: /status");
    expect(c.securityContext).toContain("Tokens everywhere.");
  });
  it("says so when the base branch has neither file, even if the PR adds them", () => {
    const c = build({}, [".shipwright/security.yml", "SECURITY.md"]);
    expect(c.securityContext).toContain(
      "No `.shipwright/security.yml` on origin/main",
    );
    expect(c.securityContext).toContain("No `SECURITY.md` on origin/main");
    expect(c.securityContext).toMatch(
      /This PR changes `\.shipwright\/security\.yml`/,
    );
    expect(c.securityContext).toMatch(/This PR changes `SECURITY\.md`/);
  });
  it("reads .github/SECURITY.md when the root file is absent", () => {
    expect(
      build({ ".github/SECURITY.md": "Kept under .github." }).securityContext,
    ).toContain("Kept under .github.");
  });
  it("treats an invalid base contract as no contract", () => {
    const c = build({ ".shipwright/security.yml": "auth: {}\n" });
    expect(c.securityContext).toMatch(/invalid.*no contract/i);
    expect(c.securityContext).toContain("version: required");
  });
});
