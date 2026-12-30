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

  test("rejects a proposal whose exclude is not a list", () => {
    const r = validateProposedPattern({
      ...SAMPLE,
      detector: { ...SAMPLE.detector, exclude: 4 },
    });
    expect(r.valid).toBe(false);
    expect(r.errors.join("\n")).toContain("exclude");
  });

  test("rejects a retired detector type and a retired default, naming each", () => {
    const type = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "route-auth" },
    });
    expect(type.valid).toBe(false);
    expect(type.errors.join("\n")).toContain("route-auth is retired");
    const base = validateProposedPattern({
      id: "x",
      extends: "shipwright/client-factory",
    });
    expect(base.valid).toBe(false);
    expect(base.errors.join("\n")).toContain(
      "shipwright/client-factory is retired",
    );
  });

  test("rejects an invalid shape regex", () => {
    const r = validateProposedPattern({
      ...SAMPLE,
      detector: { type: "single-home", shape: "(" },
    });
    expect(r.valid).toBe(false);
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
