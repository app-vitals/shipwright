import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  check,
  DEFAULT_MANIFEST_PATH,
  parseManifest,
} from "@app-vitals/agent-lib/plugin-gen";

const root = join(import.meta.dir, "..");
const manifest = parseManifest(
  readFileSync(join(root, DEFAULT_MANIFEST_PATH), "utf8"),
  DEFAULT_MANIFEST_PATH,
);

describe("plugin-src manifest", () => {
  test("parses and maps the agents tree for the claude target", () => {
    expect(manifest.mappings).toContainEqual({
      src: "plugin-src/shipwright/agents",
      out: "plugins/shipwright/agents",
      target: "claude",
    });
  });

  test("every mapped src exists", () => {
    for (const m of manifest.mappings) {
      expect(existsSync(join(root, m.src))).toBe(true);
    }
  });

  test("generated output is current with no orphan markdown", () => {
    const result = check({ root, command: "bun run generate:plugin" });
    expect(result.problems.map((p) => p.message)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
