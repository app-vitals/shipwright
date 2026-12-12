import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStamp, readPluginVersion, resolveRanBy } from "./stamp";

const dirs: string[] = [];
function root(manifest?: string): string {
  const d = mkdtempSync(join(tmpdir(), "stamp-"));
  dirs.push(d);
  if (manifest !== undefined) {
    mkdirSync(join(d, ".claude-plugin"));
    writeFileSync(join(d, ".claude-plugin", "plugin.json"), manifest);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readPluginVersion", () => {
  it("reads the version from the manifest", () => {
    expect(readPluginVersion(root('{"version":"1.2.3"}'))).toBe("1.2.3");
  });
  it("is undefined for a missing manifest, bad JSON or no version", () => {
    expect(readPluginVersion(root())).toBeUndefined();
    expect(readPluginVersion(root("{nope"))).toBeUndefined();
    expect(readPluginVersion(root('{"name":"x"}'))).toBeUndefined();
  });
});

describe("resolveRanBy", () => {
  it("autonomous wins, even with an agent id", () => {
    expect(resolveRanBy(true, { SHIPWRIGHT_AGENT_ID: "a" })).toBe(
      "agent_autonomous",
    );
  });
  it("agent id without the flag is agent_with_person", () => {
    expect(resolveRanBy(false, { SHIPWRIGHT_AGENT_ID: "a" })).toBe(
      "agent_with_person",
    );
  });
  it("no agent id (or blank) is person", () => {
    expect(resolveRanBy(false, {})).toBe("person");
    expect(resolveRanBy(false, { SHIPWRIGHT_AGENT_ID: "  " })).toBe("person");
  });
});

describe("buildStamp", () => {
  const pluginRoot = () => root('{"version":"9.9.9"}');
  it("includes the model when the environment has one", () => {
    expect(
      buildStamp({
        pluginRoot: pluginRoot(),
        autonomous: false,
        env: { ANTHROPIC_MODEL: "claude-opus-5-5" },
      }),
    ).toEqual({
      pluginVersion: "9.9.9",
      model: "claude-opus-5-5",
      ranBy: "person",
    });
  });
  it("model is null when absent or blank", () => {
    for (const env of [{}, { ANTHROPIC_MODEL: " " }]) {
      expect(
        buildStamp({ pluginRoot: pluginRoot(), autonomous: true, env }).model,
      ).toBeNull();
    }
  });
  it("omits pluginVersion when the manifest has none", () => {
    expect(
      "pluginVersion" in buildStamp({ pluginRoot: root(), autonomous: false, env: {} }),
    ).toBe(false);
  });
});

describe("CLI", () => {
  it("prints the stamp JSON", () => {
    const r = Bun.spawnSync(
      ["bun", "run", join(import.meta.dir, "stamp.ts"), "--autonomous"],
      {
        env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: root('{"version":"3.0.0"}') },
      },
    );
    expect(JSON.parse(r.stdout.toString())).toEqual({
      pluginVersion: "3.0.0",
      model: null,
      ranBy: "agent_autonomous",
    });
  });
});
