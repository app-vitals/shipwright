import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { loadReviewers } from "./reviewers.ts";
import { tempDir, writeFiles, writePlugin } from "./test-plugin.ts";

let tmp: string;
beforeEach(() => {
  tmp = tempDir();
  writePlugin(join(tmp, "mine"), "made-up");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const ENTRY = {
  id: "mine",
  type: "made-up:checker",
  plugin: { path: "mine" },
};
const write = (name: string, reviewers: unknown) =>
  writeFiles(tmp, { [name]: JSON.stringify({ reviewers }) });
const load = () =>
  loadReviewers({
    file: join(tmp, "reviewers.json"),
    installedPluginsFile: join(tmp, "installed.json"),
  });

function loaded() {
  const result = load();
  if (!result.ok) throw new Error(JSON.stringify(result.violations));
  return result.reviewers;
}
function refused() {
  const result = load();
  if (result.ok) throw new Error("expected a refusal");
  return result.violations.map((v) => `${v.file} ${v.field}: ${v.message}`);
}

describe("loadReviewers", () => {
  test("loads an entry pointing at a local plugin folder", () => {
    write("reviewers.json", [ENTRY]);
    expect(loaded()).toEqual([
      {
        id: "mine",
        type: "made-up:checker",
        agent: "checker",
        pluginDir: join(tmp, "mine"),
        publishable: false,
      },
    ]);
  });

  test("keeps areas and publishable when set", () => {
    write("reviewers.json", [
      { ...ENTRY, areas: ["security"], publishable: true },
    ]);
    expect(loaded()[0]).toMatchObject({
      areas: ["security"],
      publishable: true,
    });
  });

  test("adds the entries of the local file beside the committed one", () => {
    write("reviewers.json", [ENTRY]);
    write("reviewers.local.json", [{ ...ENTRY, id: "second" }]);
    expect(loaded().map((r) => r.id)).toEqual(["mine", "second"]);
  });

  test("resolves an installed plugin, preferring the user scope", () => {
    write("reviewers.json", [
      { ...ENTRY, plugin: { installed: "made-up@shop" } },
    ]);
    writeFiles(tmp, {
      "installed.json": JSON.stringify({
        version: 2,
        plugins: {
          "made-up@shop": [
            { scope: "project", installPath: join(tmp, "absent") },
            { scope: "user", installPath: join(tmp, "mine") },
          ],
        },
      }),
    });
    expect(loaded()[0]?.pluginDir).toBe(join(tmp, "mine"));
  });

  test.each([undefined, "not json", '{"plugins":{}}'])(
    "refuses an installed plugin that is not there (%s)",
    (text) => {
      write("reviewers.json", [
        { ...ENTRY, plugin: { installed: "made-up@shop" } },
      ]);
      if (text) writeFiles(tmp, { "installed.json": text });
      expect(refused()).toEqual([
        "reviewers.json reviewers[0].plugin.installed: reviewer mine: the plugin is not installed",
      ]);
    },
  );

  test.each([
    [{ type: ENTRY.type, plugin: ENTRY.plugin }, "reviewers[0].id"],
    [{ ...ENTRY, id: "Not An Id" }, "reviewers[0].id"],
    [{ ...ENTRY, type: "checker" }, "reviewers[0].type"],
    [{ ...ENTRY, type: "made-up:checker@opus" }, "reviewers[0].type"],
    [{ ...ENTRY, plugin: {} }, "reviewers[0].plugin"],
    [
      { ...ENTRY, plugin: { path: "mine", installed: "a@b" } },
      "reviewers[0].plugin",
    ],
    [{ ...ENTRY, plugin: { url: "x" } }, "reviewers[0].plugin.url"],
    [{ ...ENTRY, areas: "security" }, "reviewers[0].areas"],
    [{ ...ENTRY, publishable: "yes" }, "reviewers[0].publishable"],
    [{ ...ENTRY, model: "opus" }, "reviewers[0].model"],
  ])("names the file and field of %j", (entry, field) => {
    write("reviewers.json", [entry]);
    expect(refused().join("\n")).toContain(`reviewers.json ${field}: `);
  });

  test("names the local file when the fault is in it", () => {
    write("reviewers.json", [ENTRY]);
    write("reviewers.local.json", [{ ...ENTRY, id: "second", extra: 1 }]);
    expect(refused().join("\n")).toContain(
      "reviewers.local.json reviewers[0].extra: ",
    );
  });

  test.each(["reviewers.json", "reviewers.local.json"])(
    "rejects a duplicate id in %s",
    (file) => {
      write("reviewers.json", [ENTRY]);
      write(file, file === "reviewers.json" ? [ENTRY, ENTRY] : [ENTRY]);
      expect(refused().join("\n")).toContain("duplicate reviewer id");
    },
  );

  test("refuses a missing or unreadable committed file", () => {
    expect(refused().join("\n")).toContain("reviewers.json (root)");
    writeFiles(tmp, { "reviewers.json": "{" });
    expect(refused().join("\n")).toContain("reviewers.json (root)");
  });

  test.each([
    [{ plugin: { path: "absent" } }, "reviewers[0].plugin.path"],
    [{ type: "other:checker" }, "reviewers[0].type"],
    [{ type: "made-up:absent" }, "reviewers[0].type"],
  ])("names the reviewer whose type does not load: %j", (change, field) => {
    write("reviewers.json", [{ ...ENTRY, ...change }]);
    const [first] = refused();
    expect(first).toContain(`reviewers.json ${field}: reviewer mine: `);
  });
});
