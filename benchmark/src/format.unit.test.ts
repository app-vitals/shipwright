// biome-ignore-all lint/suspicious/noExplicitAny: these tests build invalid shapes
import { describe, expect, test } from "bun:test";
import { checkSet, generatedTitle, type SetEntry } from "./format.ts";
import { bytes, cleanCase, defectCase, entries } from "./test-cases.ts";

const lines = (list: SetEntry[], setId = "demo") =>
  checkSet(setId, list).violations.map(
    (v) => `${v.file}: ${v.field}: ${v.message}`,
  );

/** Violations for one case file, after `mutate` edited a valid case. */
function broken(
  mutate: (c: Record<string, any>) => void,
  make: () => Record<string, any> = defectCase,
) {
  const c = make();
  const name = `${c.id}.json`;
  mutate(c);
  return lines(entries({ [name]: c }));
}

const at = (field: string, file = "demo/case-001.json") =>
  expect.stringContaining(`${file}: ${field}: `);
const clean = "demo/case-002.json";

describe("checkSet", () => {
  test("accepts a valid set and returns its cases", () => {
    const result = checkSet(
      "demo",
      entries({
        "case-001.json": defectCase(),
        "case-002.json": cleanCase(),
      }),
    );
    expect(result.violations).toEqual([]);
    expect(result.cases.map((c) => c.id)).toEqual(["case-001", "case-002"]);
  });

  test("rejects a defect case with no label", () => {
    expect(broken((c) => delete c.labels)).toContainEqual(at("labels"));
    expect(broken((c) => (c.labels = []))).toContainEqual(at("labels"));
  });

  test("rejects an empty or inverted line range", () => {
    expect(broken((c) => (c.labels[0].lines = {}))).toContainEqual(
      at("labels[0].lines.start"),
    );
    expect(
      broken((c) => (c.labels[0].lines = { start: 3, end: 2 })),
    ).toContainEqual(at("labels[0].lines.end"));
    expect(
      broken((c) => (c.labels[0].lines = { start: 0, end: 1 })),
    ).toContainEqual(at("labels[0].lines.start"));
  });

  test("rejects a clean case with a label", () => {
    expect(
      broken((c) => (c.labels = defectCase().labels), cleanCase),
    ).toContainEqual(at("labels", clean));
  });

  test("needs a reason on a clean case only", () => {
    expect(broken((c) => delete c.cleanReason, cleanCase)).toContainEqual(
      at("cleanReason", clean),
    );
    expect(broken((c) => (c.cleanReason = "Looks fine."))).toContainEqual(
      at("cleanReason"),
    );
  });

  test.each(["head", "base"])("rejects a case with no %s", (side) => {
    expect(broken((c) => delete c[side])).toContainEqual(at(side));
  });

  const patch = () => ({
    repo: "https://example.com/org/patches.git",
    commit: "d".repeat(40),
    path: "patches/1.patch",
    direction: "reverse",
  });

  test("accepts a commit plus a patch link, and paths from a commit", () => {
    expect(
      broken((c) => (c.head = { commit: "a".repeat(40), patch: patch() })),
    ).toEqual([]);
    expect(
      broken(
        (c) =>
          (c.base = {
            commit: "a".repeat(40),
            pathsFrom: { commit: "d".repeat(40), paths: ["src/a.ts"] },
          }),
      ),
    ).toEqual([]);
  });

  test.each(["commit", "path", "repo", "direction"])(
    "rejects a patch link with no %s",
    (key) => {
      const link: Record<string, unknown> = patch();
      delete link[key];
      expect(
        broken((c) => (c.head = { commit: "a".repeat(40), patch: link })),
      ).toContainEqual(at(`head.patch.${key}`));
    },
  );

  test("rejects a head with both a patch and paths, or equal to its base", () => {
    expect(
      broken(
        (c) =>
          (c.head = {
            commit: "a".repeat(40),
            patch: patch(),
            pathsFrom: { commit: "d".repeat(40), paths: ["src/a.ts"] },
          }),
      ),
    ).toContainEqual(at("head"));
    expect(broken((c) => (c.head = { ...c.base }))).toContainEqual(at("head"));
  });

  test.each([
    ["diff", (c: any) => (c.diff = "-a\n+b")],
    ["fileContents", (c: any) => (c.fileContents = "const a = 1;")],
    ["head.patch.diff", (c: any) => (c.head.patch = { ...patch(), diff: "x" })],
    ["labels[0].snippet", (c: any) => (c.labels[0].snippet = "a()")],
    ["labels[0].description", (c: any) => (c.labels[0].description = "a\nb")],
  ])("rejects source content in %s", (field, mutate) => {
    expect(broken(mutate)).toContainEqual(at(field));
  });

  test("rejects source content in cleanReason", () => {
    expect(
      broken((c) => (c.cleanReason = "@@ -1 +1 @@\n-a\n+b"), cleanCase),
    ).toContainEqual(at("cleanReason", clean));
  });

  test("rejects a description that is not empty", () => {
    expect(broken((c) => (c.description = "Fixes a crash."))).toContainEqual(
      at("description"),
    );
  });

  test.each([
    "Fix the off-by-one",
    "Change src/a.ts to stop the crash",
    "Change src/a.ts and 1 more files",
  ])("rejects the title %p", (title) => {
    expect(broken((c) => (c.title = title))).toContainEqual(at("title"));
  });

  test.each([
    ["case-defect-1", defectCase],
    ["case-clean-7", cleanCase],
    ["Clean-7", cleanCase],
  ])("rejects the id %s, which names its kind", (id, make) => {
    const c = { ...make(), id };
    expect(lines(entries({ [`${id}.json`]: c }))).toContainEqual(
      `demo/${id}.json: id: must not contain the case's kind`,
    );
  });

  test("rejects an unsafe id and one that differs from the file name", () => {
    // Named after its id, so only the id pattern can refuse it.
    const unsafe = { ...defectCase(), id: "../x" };
    expect(lines(entries({ "../x.json": unsafe }))).toContainEqual(
      at("id", "demo/../x.json"),
    );
    expect(broken((c) => (c.id = "case-009"))).toContainEqual(at("id"));
  });

  test("checks the category, description length and file path of a label", () => {
    expect(broken((c) => (c.labels[0].category = "style"))).toContainEqual(
      at("labels[0].category"),
    );
    expect(
      broken((c) => (c.labels[0].description = "One. Two. Three. Four.")),
    ).toContainEqual(at("labels[0].description"));
    expect(broken((c) => (c.labels[0].file = "../a.ts"))).toContainEqual(
      at("labels[0].file"),
    );
  });

  test("rejects a repository URL that carries credentials", () => {
    expect(
      broken((c) => (c.repo = "https://user:pw@example.com/r.git")),
    ).toContainEqual(at("repo"));
  });

  test("reports every violation, across files", () => {
    const out = lines(
      entries(
        {
          "case-001.json": { ...defectCase(), title: "x", description: "y" },
          "case-002.json": "{ not json",
        },
        { purpose: "demo" },
      ),
    );
    expect(out).toContainEqual(at("title"));
    expect(out).toContainEqual(at("description"));
    expect(out).toContainEqual("demo/case-002.json: (root): not valid JSON");
    expect(out).toContainEqual(at("purpose", "demo/set.json"));
  });

  test("survives fields of the wrong type", () => {
    expect(
      broken((c) => Object.assign(c, { labels: [null], head: 1, id: 2 })),
    ).not.toEqual([]);
    expect(lines(entries({ "case-001.json": null }))).not.toEqual([]);
  });

  test("refuses a set whose case files do not match its hash", () => {
    const list = entries({ "case-001.json": defectCase() });
    const changed = [
      list[0] as SetEntry,
      {
        name: "case-001.json",
        bytes: bytes(`${JSON.stringify(defectCase())} `),
      },
    ];
    expect(lines(changed)).toEqual([at("contentHash", "demo/set.json")]);
  });

  test("refuses a set that records no hash", () => {
    const list = entries(
      { "case-001.json": defectCase() },
      { contentHash: undefined },
    );
    expect(lines(list)).toEqual([at("contentHash", "demo/set.json")]);
  });

  test("rejects a missing set.json, no cases, and unexpected entries", () => {
    expect(lines([])).toContainEqual(at("(root)", "demo/set.json"));
    expect(lines(entries({}))).toContainEqual(at("(root)", "demo"));
    const list = [
      ...entries({ "case-001.json": defectCase() }),
      { name: "notes.txt", bytes: bytes("hi") },
      { name: "sub", bytes: null },
    ];
    expect(lines(list)).toEqual([
      at("(root)", "demo/notes.txt"),
      at("(root)", "demo/sub"),
    ]);
  });

  test("rejects a set id that differs from its directory", () => {
    expect(
      lines(entries({ "case-001.json": defectCase() }), "other"),
    ).toContainEqual(at("id", "other/set.json"));
  });
});

describe("generatedTitle", () => {
  test("is built from the changed paths alone", () => {
    expect(generatedTitle(["b.ts"])).toBe("Change b.ts");
    expect(generatedTitle(["b.ts", "a.ts"])).toBe(
      "Change a.ts and 1 more file",
    );
    expect(generatedTitle(["c", "b", "a"])).toBe("Change a and 2 more files");
  });
});
