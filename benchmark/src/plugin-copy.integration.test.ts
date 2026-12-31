import { afterAll, describe, expect, test } from "bun:test";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  pluginVersion,
  readPluginCopy,
  writePluginCopy,
} from "./plugin-copy.ts";
import { promptVersion } from "./prompt-version.ts";
import { tempDir, writeFiles, writePlugin } from "./test-plugin.ts";

const scratch = tempDir();
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;
const fresh = () => join(scratch, String(count++));

const filesOf = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();

describe("plugin copy", () => {
  test("holds the copied folders, without instruction files", () => {
    const source = writePlugin(fresh(), "made-up", {
      "references/rules.md": "rules",
      "references/deep/CLAUDE.md": "instructions",
      "agents/AGENTS.md": "instructions",
      "CLAUDE.md": "instructions",
      "hooks/hooks.json": "{}",
      "skills/s/SKILL.md": "skill",
    });
    const copy = fresh();
    writePluginCopy(readPluginCopy(source), copy);
    expect(filesOf(copy)).toEqual([
      ".claude-plugin/plugin.json",
      "agents/checker.md",
      "references/rules.md",
    ]);
  });

  test("holds no symlink, and nothing from outside the plugin", () => {
    const outside = writeFiles(fresh(), { "secret.txt": "outside" });
    const source = writePlugin(fresh(), "made-up", {
      "references/rules.md": "rules",
      "shared/more.md": "more",
    });
    const link = (target: string, name: string) =>
      symlinkSync(target, join(source, "references", name));
    link("rules.md", "inside.md");
    link("../shared", "shared");
    link(join(outside, "secret.txt"), "file.md");
    link(outside, "folder");
    link("nowhere.md", "dangling.md");
    link("..", "loop");
    link("../references", "self");
    const copy = fresh();
    writePluginCopy(readPluginCopy(source), copy);
    const names = filesOf(copy);
    expect(names).toEqual([
      ".claude-plugin/plugin.json",
      "agents/checker.md",
      "references/inside.md",
      "references/rules.md",
      "references/shared/more.md",
    ]);
    for (const name of names) {
      expect(lstatSync(join(copy, name)).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(copy, name), "utf8")).not.toContain("outside");
    }
  });

  test("has the built-in reviewer's prompt version", () => {
    const source = join(import.meta.dir, "../../plugins/shipwright");
    const copy = fresh();
    writePluginCopy(readPluginCopy(source), copy);
    expect(promptVersion(copy, "code-reviewer")).toBe(
      promptVersion(source, "code-reviewer"),
    );
  });
});

describe("pluginVersion", () => {
  test("is the manifest's, else the package's, else unknown", () => {
    const plugin = (files: Record<string, string>) =>
      pluginVersion(writePlugin(fresh(), "made-up", files));
    const pkg = { "package.json": '{"version":"2.0.0"}' };
    expect(
      plugin({ ...pkg, ".claude-plugin/plugin.json": '{"version":"1.0.0"}' }),
    ).toBe("1.0.0");
    expect(plugin(pkg)).toBe("2.0.0");
    expect(plugin({})).toBeNull();
    expect(plugin({ "package.json": "not json" })).toBeNull();
  });
});
