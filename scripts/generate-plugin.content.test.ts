import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_MANIFEST_PATH,
  parseManifest,
} from "@app-vitals/agent-lib/plugin-gen";
import { checkAll, isHandMaintained } from "./generate-plugin.ts";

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

  test("maps the plugin sources for the codex target", () => {
    expect(manifest.mappings).toContainEqual({
      src: "plugin-src/shipwright",
      out: "plugins/shipwright",
      target: "codex",
    });
  });

  test("every mapped src exists", () => {
    for (const m of manifest.mappings) {
      expect(existsSync(join(root, m.src))).toBe(true);
    }
  });

  test("generated output is current with no orphan markdown", () => {
    expect(checkAll()).toEqual([]);
  });
});

describe("isHandMaintained", () => {
  test("treats markdown in mapped output trees as generated", () => {
    for (const path of [
      "plugins/shipwright/codex/references/x.md",
      "plugins/shipwright/codex/skills/x/SKILL.md",
      "plugins/shipwright/skills/x/SKILL.md",
      "plugins/shipwright/agents/x.md",
      "plugins/shipwright/references/x.md",
    ]) {
      expect(isHandMaintained(path)).toBe(false);
    }
  });

  test("treats markdown outside the mapped trees as hand-maintained", () => {
    expect(isHandMaintained("plugins/shipwright/README.md")).toBe(true);
    expect(isHandMaintained("plugins/shipwright/CLAUDE.md")).toBe(true);
  });
});
