import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateProposedPattern } from "./validate-proposed-pattern.ts";

const SAMPLE = {
  id: "single-retry-helper",
  kind: "enforce",
  description: "Retry with backoff lives only in src/lib/http",
  canonical_home: "src/lib/http",
  detector: {
    type: "single-home",
    symbol: "retryWithBackoff",
    home: "src/lib/http/**",
  },
  paths: ["src/**"],
};

describe("validateProposedPattern", () => {
  test("accepts a well-formed proposal", () => {
    expect(validateProposedPattern(SAMPLE)).toEqual({
      valid: true,
      errors: [],
    });
  });

  test("rejects an unknown field and a bad kind, naming each", () => {
    const r = validateProposedPattern({ ...SAMPLE, kind: "nope", extra: 1 });
    expect(r.valid).toBe(false);
    expect(r.errors.some((e) => e.includes("kind"))).toBe(true);
    expect(r.errors.some((e) => e.includes("extra"))).toBe(true);
  });

  test("rejects a proposal missing required fields", () => {
    const r = validateProposedPattern({ id: "x" });
    expect(r.valid).toBe(false);
  });

  test("rejects a non-mapping", () => {
    expect(validateProposedPattern("x").valid).toBe(false);
    expect(validateProposedPattern(null).valid).toBe(false);
  });

  test("rejects an unknown detector type", () => {
    const r = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "bogus" },
    });
    expect(r.valid).toBe(false);
    expect(r.errors.join("\n")).toContain("bogus");
  });

  test("rejects symbol and shape both set, or neither", () => {
    const both = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "single-home", symbol: "a", shape: "b" },
    });
    const neither = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "single-home" },
    });
    expect(both.valid).toBe(false);
    expect(neither.valid).toBe(false);
  });

  test("rejects an invalid shape regex", () => {
    const r = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "single-home", shape: "(" },
    });
    expect(r.valid).toBe(false);
  });
});

describe("validateProposedPattern: security detectors", () => {
  const ROUTE_AUTH = {
    id: "proposed-route-auth",
    kind: "enforce",
    description: "Routes carry an auth guard or are declared public",
    canonical_home: "middleware/",
    detector: { type: "route-auth", public: ["GET /health"] },
    paths: ["src/**"],
  };

  test("accepts a route-auth proposal with a public allowlist", () => {
    expect(validateProposedPattern(ROUTE_AUTH)).toEqual({
      valid: true,
      errors: [],
    });
  });

  test("rejects a route-auth proposal whose public is not a list", () => {
    const r = validateProposedPattern({
      ...ROUTE_AUTH,
      detector: { type: "route-auth", public: 3 },
    });
    expect(r.valid).toBe(false);
    expect(r.errors.join("\n")).toContain("public");
  });

  test("rejects a proposal whose exclude is not a list", () => {
    const r = validateProposedPattern({
      ...ROUTE_AUTH,
      detector: { type: "route-auth", public: ["GET /health"], exclude: 4 },
    });
    expect(r.valid).toBe(false);
    expect(r.errors.join("\n")).toContain("exclude");
  });
});

describe("CLI", () => {
  const script = join(import.meta.dir, "validate-proposed-pattern.ts");
  const run = (proposal: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "vpp-cli-"));
    const file = join(dir, "proposal.json");
    writeFileSync(file, JSON.stringify(proposal));
    return Bun.spawnSync(["bun", script, file]);
  };

  test("file-only argument validates and exits 0", () => {
    const r = run(SAMPLE);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toEqual({
      valid: true,
      errors: [],
    });
  });

  test("invalid proposal exits 1", () => {
    const r = run({ id: "x" });
    expect(r.exitCode).toBe(1);
    expect(JSON.parse(r.stdout.toString()).valid).toBe(false);
  });
});
