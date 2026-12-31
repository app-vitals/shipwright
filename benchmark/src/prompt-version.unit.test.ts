import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { promptFiles, promptVersion } from "./prompt-version.ts";
import { tempDir, writeFiles, writePlugin } from "./test-plugin.ts";

let tmp: string;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const DEFINITION = [
  "Read `references/rules.md` (relative to the plugin root),",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal form definitions use
  "then ${CLAUDE_PLUGIN_ROOT}/references/root.md and",
  "[linked](../references/linked.md#part). Also references/plain.yml.",
].join("\n");

const FILES = {
  "agents/checker.md": DEFINITION,
  "references/rules.md": "See [next](deep/next.md) and `sibling.md`.\n",
  "references/sibling.md": "sibling\n",
  "references/deep/next.md": "See <plugin-dir>/references/last.md\n",
  "references/last.md": "Back to `references/rules.md`.\n",
  "references/root.md": "root\n",
  "references/linked.md": "linked\n",
  "references/plain.yml": "a: 1\n",
  "references/unused.md": "nobody mentions this\n",
};

const names = (dir: string) =>
  promptFiles(dir, "checker").map((file) => file.name);
const version = (dir: string) => promptVersion(dir, "checker");
const plugin = (files: Record<string, string> = {}, at = "plugin") =>
  writePlugin(join(tmp, at), "made-up", { ...FILES, ...files });

describe("prompt files", () => {
  test("are the definition and every file it references, transitively", () => {
    expect(names(plugin())).toEqual([
      "agents/checker.md",
      "references/deep/next.md",
      "references/last.md",
      "references/linked.md",
      "references/plain.yml",
      "references/root.md",
      "references/rules.md",
      "references/sibling.md",
    ]);
  });

  test("include the files of a referenced folder", () => {
    const dir = plugin({
      "agents/checker.md": "Apply every rule in references/set/ to tests/.",
      "references/set/one.yml": "1",
      "references/set/more/two.yml": "2",
      "tests/other.ts": "not given to the reviewer",
    });
    expect(names(dir)).toEqual([
      "agents/checker.md",
      "references/set/more/two.yml",
      "references/set/one.yml",
    ]);
  });

  test("do not take an ordinary word for a folder", () => {
    const dir = plugin({
      "agents/checker.md": "See references/rules/base.md.",
      "references/rules/base.md": "Do the review and merge.",
      "references/rules/review/one.md": "1",
      "references/rules/merge/two.md": "2",
    });
    expect(names(dir)).toEqual([
      "agents/checker.md",
      "references/rules/base.md",
    ]);
  });

  test("leave out what the reviewer is not given", () => {
    const dir = plugin({
      "agents/checker.md":
        "See CLAUDE.md, scripts/run.ts, package.json, references/CLAUDE.md, references/AGENTS.md and references/.",
      "CLAUDE.md": "x",
      "package.json": "{}",
      "scripts/run.ts": "x",
      "references/CLAUDE.md": "x",
      "references/AGENTS.md": "x",
    });
    expect(names(dir)).toEqual(["agents/checker.md"]);
  });

  test("skip a reference that does not exist, until it does", () => {
    const dir = plugin({ "agents/checker.md": "Read references/later.md." });
    const before = version(dir);
    expect(names(dir)).toEqual(["agents/checker.md"]);
    writeFiles(dir, { "references/later.md": "now here" });
    expect(version(dir)).not.toBe(before);
  });

  test("never read a file outside the plugin", () => {
    writeFiles(tmp, {
      "outside.md": "outside",
      "outside-dir/inner.md": "outside",
    });
    const dir = plugin({
      "agents/checker.md": [
        "../../outside.md",
        `${join(tmp, "outside.md")}`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal form definitions use
        "${CLAUDE_PLUGIN_ROOT}/../outside.md",
        "references/escape.md",
        "references/escape-dir/inner.md",
        "references/escape-dir",
      ].join(" "),
    });
    symlinkSync(join(tmp, "outside.md"), join(dir, "references/escape.md"));
    symlinkSync(join(tmp, "outside-dir"), join(dir, "references/escape-dir"));
    expect(names(dir)).toEqual(["agents/checker.md"]);
  });

  test("end on a symlink loop between folders", () => {
    const dir = plugin({
      "agents/checker.md": "references/set",
      "references/set/one.md": "1",
    });
    symlinkSync(".", join(dir, "references/set/again"));
    expect(names(dir)).toEqual(["agents/checker.md", "references/set/one.md"]);
  });

  test("refuse a definition that is missing or links outside", () => {
    const dir = plugin();
    expect(() => promptFiles(dir, "absent")).toThrow("agents/absent.md");
    writeFiles(tmp, { "outside.md": "outside" });
    symlinkSync(join(tmp, "outside.md"), join(dir, "agents/linked.md"));
    expect(() => promptFiles(dir, "linked")).toThrow("agents/linked.md");
  });
});

describe("prompt version", () => {
  test("is a sha256 that does not depend on where the plugin is", () => {
    const first = version(plugin());
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(version(plugin({}, "elsewhere/copy"))).toBe(first);
  });

  test.each(["agents/checker.md", "references/last.md"] as const)(
    "changes with one character of %s",
    (file) => {
      const dir = plugin();
      const before = version(dir);
      writeFiles(dir, { [file]: `${FILES[file]}.` });
      expect(version(dir)).not.toBe(before);
      writeFiles(dir, { [file]: FILES[file] });
      expect(version(dir)).toBe(before);
    },
  );

  test("ignores a file nothing references", () => {
    const dir = plugin();
    const before = version(dir);
    writeFiles(dir, { "references/unused.md": "changed" });
    expect(version(dir)).toBe(before);
  });
});
