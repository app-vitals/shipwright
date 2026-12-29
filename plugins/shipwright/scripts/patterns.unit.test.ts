/**
 * plugins/shipwright/scripts/patterns.unit.test.ts
 *
 * Unit tests for patterns.ts and a content test that the schema reference
 * documents every field.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectForbiddenPattern,
  detectImportBoundary,
} from "./pattern-detectors.ts";
import {
  DETECTOR_LIST_KEYS,
  loadPatterns,
  PatternError,
  PLUGIN_DEFAULTS_DIR,
} from "./patterns.ts";

const BASE = `
id: shipwright/no-raw-sql
kind: enforce
description: No raw SQL in handlers
detector:
  type: forbidden-pattern
  pattern: "\\\\$queryRaw"
paths: ["src/**"]
severity: high
route: review
`;

function setup(defaults: Record<string, string>, repo: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "patterns-"));
  const dd = join(root, "defaults");
  mkdirSync(dd);
  for (const [n, c] of Object.entries(defaults)) writeFileSync(join(dd, n), c);
  const rd = join(root, ".shipwright/patterns");
  mkdirSync(rd, { recursive: true });
  for (const [n, c] of Object.entries(repo)) writeFileSync(join(rd, n), c);
  return { repoRoot: root, defaultsDir: dd };
}

function errorsOf(o: { repoRoot: string; defaultsDir: string }): string[] {
  try {
    loadPatterns(o);
  } catch (e) {
    expect(e).toBeInstanceOf(PatternError);
    return (e as PatternError).errors;
  }
  throw new Error("expected load to throw");
}

describe("loadPatterns", () => {
  test("returns defaults with filled defaults for optional fields", () => {
    const set = loadPatterns(setup({ "a.yml": BASE }, {}));
    expect(set.patterns).toHaveLength(1);
    expect(set.patterns[0].baseline).toBe(
      ".shipwright/patterns/baselines/shipwright/no-raw-sql.json",
    );
  });

  test("default and same-named repo pattern get distinct baseline paths", () => {
    const repo = `id: no-raw-sql\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern}\npaths: ["**"]\n`;
    const set = loadPatterns(setup({ "a.yml": BASE }, { "r.yml": repo }));
    const byId = Object.fromEntries(
      set.patterns.map((p) => [p.id, p.baseline]),
    );
    expect(byId["shipwright/no-raw-sql"]).toBe(
      ".shipwright/patterns/baselines/shipwright/no-raw-sql.json",
    );
    expect(byId["no-raw-sql"]).toBe(
      ".shipwright/patterns/baselines/no-raw-sql.json",
    );
  });

  test("a custom baseline overrides the default path", () => {
    const repo = `id: mine\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern}\npaths: ["**"]\nbaseline: custom/b.json\n`;
    const set = loadPatterns(setup({}, { "mine.yml": repo }));
    expect(set.patterns[0].baseline).toBe("custom/b.json");
  });

  test("accepts optional principle and canonical_home and passes them through", () => {
    const repo = `id: mine\nkind: exemplar\ndescription: d\ndetector: {type: single-home}\npaths: ["**"]\nprinciple: no-raw-sql\ncanonical_home: src/db.ts\n`;
    const set = loadPatterns(setup({}, { "mine.yml": repo }));
    expect(set.patterns[0].principle).toBe("no-raw-sql");
    expect(set.patterns[0].canonical_home).toBe("src/db.ts");
  });

  test.each(["principle", "canonical_home"])(
    "empty %s is rejected",
    (field) => {
      const repo = `id: m\nkind: exemplar\ndescription: d\ndetector: {type: single-home}\npaths: ["**"]\n${field}: ""\n`;
      const e = errorsOf(setup({}, { "m.yml": repo })).join("\n");
      expect(e).toContain(`m.yml: ${field}: must be a non-empty string`);
    },
  );

  test("adds repo patterns alongside defaults", () => {
    const repo = `id: mine\nkind: exemplar\ndescription: d\ndetector: {type: single-home}\npaths: ["**"]\n`;
    const set = loadPatterns(setup({ "a.yml": BASE }, { "mine.yml": repo }));
    expect(set.patterns.map((p) => p.id).sort()).toEqual([
      "mine",
      "shipwright/no-raw-sql",
    ]);
  });

  test("extends tightens a default and replaces it", () => {
    const repo = `id: strict-sql\nextends: shipwright/no-raw-sql\nseverity: critical\ndetector: {type: forbidden-pattern, flags: i}\n`;
    const set = loadPatterns(setup({ "a.yml": BASE }, { "s.yml": repo }));
    expect(set.patterns).toHaveLength(1);
    const p = set.patterns[0];
    expect(p.id).toBe("strict-sql");
    expect(p.severity).toBe("critical");
    expect(p.paths).toEqual(["src/**"]);
    expect(p.detector).toMatchObject({ pattern: "\\$queryRaw", flags: "i" });
    expect("extends" in p).toBe(false);
  });

  test("disable with a reason removes the default and records it", () => {
    const repo = `id: shipwright/no-raw-sql\ndisabled: we use a query builder\n`;
    const set = loadPatterns(setup({ "a.yml": BASE }, { "d.yml": repo }));
    expect(set.patterns).toHaveLength(0);
    expect(set.disabled[0]).toMatchObject({
      id: "shipwright/no-raw-sql",
      reason: "we use a query builder",
    });
  });

  test("disable without a reason is rejected naming file and field", () => {
    const o = setup(
      { "a.yml": BASE },
      { "d.yml": "id: shipwright/no-raw-sql\ndisabled: ''\n" },
    );
    expect(errorsOf(o).join("\n")).toMatch(
      /d\.yml: disabled: must be a non-empty reason/,
    );
  });

  test("repo pattern without severity or route gets medium/review defaults", () => {
    const repo = `id: mine\nkind: enforce\ndescription: d\ndetector:\n  type: forbidden-pattern\n  pattern: x\npaths: ["src/**"]\n`;
    const p = loadPatterns(setup({}, { "m.yml": repo })).patterns[0];
    expect(p.severity).toBe("medium");
    expect(p.route).toBe("review");
  });

  test("disable alongside other fields is rejected", () => {
    const o = setup(
      { "a.yml": BASE },
      { "d.yml": "id: shipwright/no-raw-sql\ndisabled: x\nseverity: low\n" },
    );
    expect(errorsOf(o).join("\n")).toMatch(
      /d\.yml: severity: not allowed alongside disabled/,
    );
  });

  test("disabling an unknown default is rejected", () => {
    const o = setup({}, { "d.yml": "id: shipwright/nope\ndisabled: x\n" });
    expect(errorsOf(o).join("\n")).toMatch(
      /d\.yml: id: no default pattern shipwright\/nope/,
    );
  });

  test("extends an unknown default is rejected", () => {
    const o = setup({}, { "e.yml": "id: x\nextends: shipwright/nope\n" });
    expect(errorsOf(o).join("\n")).toMatch(/e\.yml: extends: unknown default/);
  });

  test("unknown fields are rejected with file and field", () => {
    const o = setup(
      {},
      { "u.yml": `${BASE.replace("shipwright/no-raw-sql", "u")}colour: red\n` },
    );
    expect(errorsOf(o)).toContain(
      `${join(o.repoRoot, ".shipwright/patterns/u.yml")}: colour: unknown field`,
    );
  });

  test("schema violations name the file and field", () => {
    const bad = BASE.replace("shipwright/no-raw-sql", "bad")
      .replace("enforce", "nope")
      .replace("high", "huge")
      .replace("review", "yolo");
    const e = errorsOf(setup({}, { "bad.yml": bad })).join("\n");
    expect(e).toMatch(/bad\.yml: kind: must be one of/);
    expect(e).toMatch(/bad\.yml: severity: must be one of/);
    expect(e).toMatch(/bad\.yml: route: must be one of/);
  });

  test("missing required fields are reported", () => {
    const e = errorsOf(setup({}, { "m.yml": "id: m\n" })).join("\n");
    for (const f of ["kind", "description", "detector", "paths"])
      expect(e).toContain(`m.yml: ${f}: required`);
  });

  test("a full pattern's detector must have a type", () => {
    const repo = `id: m\nkind: enforce\ndescription: d\ndetector: {pattern: x}\npaths: ["src/**"]\n`;
    expect(errorsOf(setup({}, { "m.yml": repo })).join("\n")).toContain(
      "m.yml: detector.type: required",
    );
  });

  test("an extends override's detector.type must be a non-empty string", () => {
    const repo = `id: s\nextends: shipwright/no-raw-sql\ndetector: {type: 1}\n`;
    expect(
      errorsOf(setup({ "a.yml": BASE }, { "s.yml": repo })).join("\n"),
    ).toContain("s.yml: detector.type: must be a non-empty string");
  });

  test.each([
    ["[]", "paths: must be a non-empty list of globs"],
    ['"src/**"', "paths: must be a non-empty list of globs"],
    ['[""]', "paths[0]: must be a non-empty string"],
    ['["src/**", 1]', "paths[1]: must be a non-empty string"],
  ])("paths %s is rejected", (paths, msg) => {
    const repo = `id: m\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern}\npaths: ${paths}\n`;
    expect(errorsOf(setup({}, { "m.yml": repo })).join("\n")).toContain(
      `m.yml: ${msg}`,
    );
  });

  test.each([
    ["[]", "applies_when: must be a non-empty list of globs"],
    ['"src/**"', "applies_when: must be a non-empty list of globs"],
    ['[""]', "applies_when[0]: must be a non-empty string"],
    ['["src/**", 1]', "applies_when[1]: must be a non-empty string"],
  ])("applies_when %s is rejected", (appliesWhen, msg) => {
    const repo = `id: m\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern}\npaths: ["src/**"]\napplies_when: ${appliesWhen}\n`;
    expect(errorsOf(setup({}, { "m.yml": repo })).join("\n")).toContain(
      `m.yml: ${msg}`,
    );
  });

  test.each(["../escape", "Bad_Id"])("id %s is rejected", (id) => {
    const repo = `id: ${id}\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern}\npaths: ["src/**"]\n`;
    expect(errorsOf(setup({}, { "m.yml": repo })).join("\n")).toContain(
      "m.yml: id: required, lowercase letters, digits and dashes",
    );
  });

  test("malformed YAML is reported with the file", () => {
    expect(errorsOf(setup({}, { "x.yml": "id: [\n" })).join("\n")).toMatch(
      /x\.yml: \(root\): malformed YAML/,
    );
  });

  test("repo ids cannot claim the shipwright namespace; defaults must have it", () => {
    expect(errorsOf(setup({}, { "n.yml": BASE })).join("\n")).toMatch(
      /n\.yml: id: repo patterns must not use a namespace/,
    );
    expect(
      errorsOf(setup({ "d.yml": BASE.replace("shipwright/", "") }, {})).join(
        "\n",
      ),
    ).toMatch(/d\.yml: id: plugin defaults must be namespaced/);
  });

  test("duplicate repo ids are rejected", () => {
    const one = BASE.replace("shipwright/no-raw-sql", "dup");
    expect(
      errorsOf(setup({}, { "a.yml": one, "b.yml": one })).join("\n"),
    ).toMatch(/b\.yml: id: duplicate dup/);
  });

  test("no repo patterns dir and no defaults is an empty set", () => {
    const root = mkdtempSync(join(tmpdir(), "patterns-"));
    expect(loadPatterns({ repoRoot: root })).toEqual({
      patterns: [],
      disabled: [],
      extended: [],
    });
  });

  test("reports each extended default once", () => {
    const ext = (id: string) => `id: ${id}\nextends: shipwright/no-raw-sql\n`;
    const set = loadPatterns(
      setup({ "a.yml": BASE }, { "a.yml": ext("one"), "b.yml": ext("two") }),
    );
    expect(set.extended).toEqual(["shipwright/no-raw-sql"]);
  });

  test("reads the repo's patterns through an injected source", () => {
    const { defaultsDir } = setup({ "a.yml": BASE }, {});
    const files: Record<string, string> = {
      "mine.yml": "id: mine\nextends: shipwright/no-raw-sql\n",
      "notes.md": "not a pattern",
    };
    const listed: string[] = [];
    const set = loadPatterns({
      repoRoot: "",
      defaultsDir,
      source: {
        list: (dir) => {
          listed.push(dir);
          return Object.keys(files);
        },
        read: (p) => files[p.slice(p.lastIndexOf("/") + 1)] as string,
      },
    });
    expect(listed).toEqual([".shipwright/patterns"]);
    expect(set.patterns.map((p) => p.id)).toEqual(["mine"]);
  });
});

describe("retired defaults and detector types", () => {
  const load = (body: string, dd = PLUGIN_DEFAULTS_DIR) =>
    errorsOf({ ...setup({}, { "o.yml": body }), defaultsDir: dd });

  test.each([
    "authz-in-service",
    "client-factory",
    "constant-time-secrets",
    "default-deny-routes",
    "least-privilege-tokens",
    "no-secrets-in-logs",
  ])("extending shipwright/%s names it and says what to do", (name) => {
    const errors = load(`id: o\nextends: shipwright/${name}\n`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      `o.yml: extends: shipwright/${name} is retired`,
    );
    expect(errors[0]).toContain("delete this file");
    expect(errors[0]).toContain("baseline");
    expect(errors[0]).toContain("patternExemptions");
    expect(errors[0]).toContain("docs/migration.md");
  });

  test.each(["route-auth", "secret-comparison", "secret-logging"])(
    "a pattern using the %s detector names it and says what to do",
    (type) => {
      const errors = load(
        `id: o\nkind: enforce\ndescription: d\ndetector: {type: ${type}}\npaths: ["**"]\n`,
      );
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(`o.yml: detector.type: ${type} is retired`);
      expect(errors[0]).toContain("docs/migration.md");
    },
  );

  test("an override that retypes a kept default to a retired type is rejected", () => {
    const errors = load(
      "id: o\nextends: shipwright/layering\ndetector: {type: route-auth}\n",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("detector.type: route-auth is retired");
  });

  test("settings that went with the retired rule add no further errors", () => {
    const errors = load(
      "id: o\nextends: shipwright/default-deny-routes\ndetector: {replace: [public], public: []}\n",
    );
    expect(errors).toHaveLength(1);
  });

  test("disabling a retired default says to delete the file", () => {
    const errors = load(
      "id: shipwright/client-factory\ndisabled: handled elsewhere\n",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(
      "o.yml: id: shipwright/client-factory is retired",
    );
    expect(errors[0]).toContain("delete this file");
  });

  test("the error is the same when no defaults are loaded", () => {
    const body = "id: o\nextends: shipwright/client-factory\n";
    expect(load(body, "")[0]).toContain("shipwright/client-factory is retired");
  });

  test("a repo pattern may reuse a retired default's bare name", () => {
    const { patterns } = loadPatterns(
      setup(
        {},
        { "o.yml": BASE.replace("shipwright/no-raw-sql", "client-factory") },
      ),
    );
    expect(patterns.map((p) => p.id)).toEqual(["client-factory"]);
  });
});

describe("extends: detector list settings", () => {
  const LISTS = `
id: shipwright/lists
kind: enforce
description: A default with list settings
detector:
  type: forbidden-pattern
  pattern: x
  allow: [one, two]
  exclude: ["**/*.test.*"]
  from: ["@prisma/client", "**/db"]
paths: ["src/**"]
`;

  /** The detector of one repo pattern extending LISTS with `detector`. */
  const merged = (detector: string, base = LISTS) =>
    loadPatterns(
      setup(
        { "a.yml": base },
        {
          "o.yml": `id: o\nextends: shipwright/lists\ndetector: ${detector}\n`,
        },
      ),
    ).patterns[0].detector;

  const rejected = (detector: string) =>
    errorsOf(
      setup(
        { "a.yml": LISTS },
        {
          "o.yml": `id: o\nextends: shipwright/lists\ndetector: ${detector}\n`,
        },
      ),
    ).join("\n");

  test("adds one allowed line and one excluded file to the default's", () => {
    const d = merged('{allow: [three], exclude: ["**/gen/**"]}');
    expect(d.allow).toEqual(["one", "two", "three"]);
    expect(d.exclude).toEqual(["**/*.test.*", "**/gen/**"]);
    expect(d.from).toEqual(["@prisma/client", "**/db"]);
  });

  test("an entry the default already has appears once", () => {
    expect(merged("{allow: [two, x, x]}").allow).toEqual(["one", "two", "x"]);
  });

  test("a string adds as one item where a string or list is accepted", () => {
    expect(merged('{from: "**/dao"}').from).toEqual([
      "@prisma/client",
      "**/db",
      "**/dao",
    ]);
    const base = LISTS.replace('["@prisma/client", "**/db"]', '"**/db"');
    expect(merged('{from: ["**/dao"]}', base).from).toEqual([
      "**/db",
      "**/dao",
    ]);
  });

  test("a setting the default does not have is taken as written", () => {
    expect(merged('{home: "src/a.ts"}').home).toBe("src/a.ts");
  });

  test("replace swaps out only the named lists and is not passed on", () => {
    const d = merged(
      '{replace: [allow], allow: [only], exclude: ["**/gen/**"]}',
    );
    expect(d.allow).toEqual(["only"]);
    expect(d.exclude).toEqual(["**/*.test.*", "**/gen/**"]);
    expect("replace" in d).toBe(false);
  });

  test("an empty list adds nothing, and clears the default when replacing", () => {
    expect(merged("{allow: []}").allow).toEqual(["one", "two"]);
    expect(merged("{replace: [allow], allow: []}").allow).toEqual([]);
  });

  test.each([
    ["{allow: x}", "allow", "x"],
    ["{allow: null}", "allow", null],
    ["{allow: 3}", "allow", 3],
    ['{allow: [""]}', "allow", [""]],
    ["{from: []}", "from", []],
    ["{from: 3}", "from", 3],
    ["{from: null}", "from", null],
  ])("%s is left for the detector to reject", (detector, key, value) => {
    const got = merged(detector)[key];
    if (Array.isArray(value) && value.length > 0)
      expect(got).toEqual(["one", "two", ...value]);
    else expect(got).toEqual(value);
    const p = { id: "o", detector: merged(detector), paths: ["**"] };
    p.detector.type = key === "from" ? "import-boundary" : "forbidden-pattern";
    expect(() => runDetectorFor(p)).toThrow(`o: detector.${key}: must be`);
  });

  test.each([
    ["{replace: allow, allow: []}", "detector.replace: must be a list"],
    [
      "{replace: [pattern], pattern: x}",
      "detector.replace[0]: must be one of exclude, allow, from, home, function",
    ],
    [
      "{replace: [allow, home], allow: []}",
      "detector.replace[1]: detector.home is not set in this file",
    ],
  ])("%s is rejected", (detector, message) => {
    expect(rejected(detector)).toContain(`o.yml: ${message}`);
  });

  test("replace without extends is rejected", () => {
    const repo = `id: m\nkind: enforce\ndescription: d\ndetector: {type: forbidden-pattern, pattern: x, allow: [y], replace: [allow]}\npaths: ["**"]\n`;
    expect(errorsOf(setup({}, { "m.yml": repo })).join("\n")).toContain(
      "m.yml: detector.replace: only allowed with extends",
    );
  });

  test("a changed detector type adds only to exclude", () => {
    const d = merged('{type: import-boundary, from: ["y"], exclude: ["z"]}');
    expect(d.from).toEqual(["y"]);
    expect(d.exclude).toEqual(["**/*.test.*", "z"]);
  });

  test("restating the default's type still adds", () => {
    expect(merged("{type: forbidden-pattern, allow: [x]}").allow).toHaveLength(
      3,
    );
  });

  test("top-level lists still replace", () => {
    const p = loadPatterns(
      setup(
        { "a.yml": `${LISTS}applies_when: ["src/**"]\n` },
        {
          "o.yml": `id: o\nextends: shipwright/lists\npaths: ["lib/**"]\napplies_when: ["lib/**"]\n`,
        },
      ),
    ).patterns[0];
    expect(p.paths).toEqual(["lib/**"]);
    expect(p.applies_when).toEqual(["lib/**"]);
  });
});

/** Run the detector for `p` over no files: option errors still surface. */
function runDetectorFor(p: {
  id: string;
  detector: { type: string };
  paths: string[];
}) {
  return p.detector.type === "import-boundary"
    ? detectImportBoundary(p, [])
    : detectForbiddenPattern(p, []);
}

describe("extends: shipped defaults", () => {
  /** The named shipped default, extended by `detector`. */
  const extend = (name: string, detector: string) =>
    loadPatterns({
      ...setup(
        {},
        {
          "o.yml": `id: o\nextends: shipwright/${name}\ndetector: ${detector}\n`,
        },
      ),
      defaultsDir: PLUGIN_DEFAULTS_DIR,
    }).patterns.find((p) => p.id === "o") as never;

  test("an added list entry keeps the default's", () => {
    const flagged = (detector: string) =>
      detectImportBoundary(extend("layering", detector), [
        {
          path: "src/routes/a.ts",
          content: 'import a from "@prisma/client";\nimport b from "../dao";\n',
        },
      ]).map((v) => v.line);
    expect(flagged("{}")).toEqual([1]);
    expect(flagged('{from: "**/dao"}')).toEqual([1, 2]);
    expect(flagged('{replace: [from], from: "**/dao"}')).toEqual([2]);
  });

  test("a regex setting replaces the default's", () => {
    const flagged = (detector: string) =>
      detectForbiddenPattern(
        extend("no-client-side-filtering", detector),
        [{ path: "src/tools/a.ts", content: "res.items.filter(Boolean);" }],
      ).length;
    expect(flagged("{}")).toBe(1);
    expect(flagged("{pattern: zzz}")).toBe(0);
  });
});

describe("pattern schema", () => {
  test("detector.replace allows exactly the loader's list settings", () => {
    const schema = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../references/schemas/pattern.schema.json"),
        "utf8",
      ),
    );
    expect(schema.properties.detector.properties.replace.items.enum).toEqual([
      ...DETECTOR_LIST_KEYS,
    ]);
  });
});

describe("schema reference", () => {
  const doc = readFileSync(
    join(import.meta.dir, "../references/patterns-schema.md"),
    "utf8",
  );
  test.each([
    "id",
    "kind",
    "description",
    "canonical_home",
    "detector",
    "paths",
    "severity",
    "route",
    "principle",
    "baseline",
    "extends",
    "disabled",
  ])("documents %s", (field) => {
    expect(doc).toContain(`\`${field}\``);
  });
});
