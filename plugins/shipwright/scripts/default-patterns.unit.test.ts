import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPatterns } from "./patterns.ts";

const DEFAULTS = join(import.meta.dir, "..", "references", "patterns");
const IDS = [
  "authz-in-service",
  "client-factory",
  "config-format",
  "layering",
  "no-client-side-filtering",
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
    for (const id of IDS.filter((i) => !i.endsWith("config-format")))
      if (!id.endsWith("no-client-side-filtering"))
        expect(patterns.find((p) => p.id === id)?.canonical_home).toBeTruthy();
  });

  it("states the structured-config rule in config-format", () => {
    const d = patterns.find((p) => p.id === "shipwright/config-format")
      ?.description as string;
    expect(d).toContain(".json or .yml");
    expect(d).toContain("docs/");
  });
});
