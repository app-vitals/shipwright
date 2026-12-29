import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { planClose } from "./patrol-close.ts";
import { mapPatternFindings } from "./pattern-findings.ts";
import { planPatternTasks } from "./pattern-tasks.ts";

const CLI = join(import.meta.dir, "pattern-check.ts");
const DEFAULTS = join(import.meta.dir, "..", "references", "patterns");
const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "default-patterns-"));
  dirs.push(d);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(repo: string) {
  const r = Bun.spawnSync(
    ["bun", CLI, "--repo", repo, "--defaults", DEFAULTS],
    { stdout: "pipe", stderr: "pipe" },
  );
  return { code: r.exitCode, json: JSON.parse(r.stdout.toString()) };
}

const ALL = [
  "shipwright/config-format",
  "shipwright/layering",
  "shipwright/no-client-side-filtering",
  "shipwright/required-scope-argument",
];

describe("default patterns on fixtures", () => {
  it("are inert on a repo without the layout", () => {
    const { code, json } = run(
      fixture({ "src/index.ts": 'import { db } from "./db";\neval(1);\n' }),
    );
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(4);
    expect([...json.notApplicable].sort()).toEqual(ALL);
    expect(json.patterns).toEqual([]);
    expect(json.totals).toEqual({
      new: 0,
      known: 0,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
    });
  });

  it("flag violations on a repo with the layout", () => {
    const { code, json } = run(
      fixture({
        "src/routes/users.ts": 'import { prisma } from "../db/client";\n',
        "src/services/users.ts":
          "export function listUsers(scope?: Scope) {}\n",
        "src/tools/search.ts": "return res.items.filter((i) => i.ok);\n",
        ".shipwright/notes.md": "# prose\n",
      }),
    );
    expect(code).toBe(1);
    const by = Object.fromEntries(
      json.patterns.map((p: { id: string; counts: { new: number } }) => [
        p.id,
        p.counts.new,
      ]),
    );
    expect(by).toEqual(Object.fromEntries(ALL.map((id) => [id, 1])));
    expect(json.notApplicable).toEqual([]);
  });
});

type Hit = { file: string; snippet: string };

describe("the entropy patrol and a retired default", () => {
  const REPO = "acme/widget";
  const task = (rule: string) => ({
    id: `entropy-pattern-${rule}-widget-2026-W52`,
    status: "blocked",
    source: "entropy-fix",
    repo: REPO,
  });

  it("closes its open tasks and files none for code it used to flag", () => {
    const { json } = run(
      fixture({
        "src/routes/open.ts": `
import { db } from "../db";
app.get("/open", (c) => c.json({}));
if (user.isAdmin() && token === expected) console.log(token);
const client = new PrismaClient();
const grant = { scope: "*" };
`,
        "src/clients/a.ts": "export const x = 1;\n",
      }),
    );
    const { findings } = mapPatternFindings(json);
    const kept = task("shipwright-layering");
    const retired = [
      "shipwright-authz-in-service",
      "shipwright-client-factory",
      "shipwright-constant-time-secrets",
      "shipwright-default-deny-routes",
      "shipwright-least-privilege-tokens",
      "shipwright-no-secrets-in-logs",
      // A repo pattern that extended one, deleted with it.
      "route-default-deny",
    ].map(task);

    const plan = planClose(
      "entropy",
      REPO,
      {
        scan: "entropy-scan",
        outcome: "ok",
        reported: findings.map((f) => f.ruleId),
        skipped: [],
      },
      [kept, ...retired],
    );
    expect(plan.close.map((c) => c.id)).toEqual(retired.map((t) => t.id));
    expect(plan.keep.map((k) => k.id)).toEqual([kept.id]);

    const filed = planPatternTasks(findings, REPO, "2027-W01", []);
    expect(filed.map((t) => t.id)).toEqual([
      "entropy-pattern-shipwright-layering-widget-2027-W01",
    ]);
  });
});

/** Run the defaults and map each pattern id to the files it reports, sorted. */
function reportedFiles(files: Record<string, string>) {
  const { json } = run(fixture(files));
  return Object.fromEntries(
    (json.patterns as { id: string; new: Hit[] }[]).map((p) => [
      p.id,
      [...new Set(p.new.map((v) => v.file))].sort(),
    ]),
  );
}

const same = (paths: string[], body: string) =>
  Object.fromEntries(paths.map((path) => [path, body]));

/** The test-file and test-folder shapes under `dir`. */
const testShapes = (dir: string) => [
  `${dir}/a.test.ts`,
  `${dir}/a.spec.ts`,
  `${dir}/a.fixtures.ts`,
  `${dir}/__tests__/a.ts`,
  `${dir}/__mocks__/a.ts`,
  `${dir}/test/a.ts`,
  `${dir}/tests/a.ts`,
  `${dir}/test-helpers/a.ts`,
  `${dir}/test-support/a.ts`,
  `${dir}/e2e/a.ts`,
  `${dir}/fixtures/a.ts`,
  `test-support/${dir}/a.ts`,
];

const OPTIONAL_SCOPE = "export function listUsers(scope?: Scope) {}\n";

describe("default production-code patterns skip test files", () => {
  it.each([
    ["layering", "src/routes", 'import { db } from "../db";\n'],
    ["no-client-side-filtering", "src/tools", "res.items.filter(Boolean);\n"],
    ["required-scope-argument", "src/repositories", OPTIONAL_SCOPE],
  ])("%s reports the source file only", (id, dir, body) => {
    const found = reportedFiles(
      same([`${dir}/real.ts`, ...testShapes(dir)], body),
    );
    expect(found[`shipwright/${id}`]).toEqual([`${dir}/real.ts`]);
  });
});

/** Entry code of deployable services held in a top-level services/ folder. */
const WHOLE_SERVICES = [
  "services/billing-api/src/index.ts",
  "services/billing-api/src/db.ts",
  "services/mailer/index.ts",
  "services/reports/main.ts",
  "services/web/src/server.ts",
];
/** Layer code: a services/ folder inside the source, or files directly in one. */
const SERVICE_LAYER = [
  "apps/api/services/billing.ts",
  "services/billing-api/src/services/charge.ts",
  "services/billing.ts",
  "src/services/billing.ts",
  "src/services/users/index.ts",
];

describe("default patterns and a top-level services/ folder of services", () => {
  it("required-scope-argument reports service-layer files, not whole services", () => {
    const found = reportedFiles(
      same([...WHOLE_SERVICES, ...SERVICE_LAYER], OPTIONAL_SCOPE),
    );
    expect(found["shipwright/required-scope-argument"]).toEqual(SERVICE_LAYER);
  });

  it("still reads the other layer folders inside a whole service", () => {
    const found = reportedFiles({
      "services/api/src/routes/users.ts": 'import { db } from "../db";\n',
    });
    expect(found["shipwright/layering"]).toEqual([
      "services/api/src/routes/users.ts",
    ]);
  });

  it("is inert for required-scope-argument when services/ holds only services", () => {
    const { json } = run(fixture(same(WHOLE_SERVICES, OPTIONAL_SCOPE)));
    expect(json.notApplicable).toContain("shipwright/required-scope-argument");
  });

  // The overrides documented in references/patterns-schema.md.
  const LAYER_GLOBS =
    '["services/**/*.ts", "*/**/services/**/*.ts", "**/repositories/**/*.ts"]';

  it("reads layer subfolders for required-scope-argument when paths and applies_when are overridden", () => {
    const found = reportedFiles({
      "services/users/index.ts": OPTIONAL_SCOPE,
      ".shipwright/patterns/scope-argument.yml": `id: scope-argument
extends: shipwright/required-scope-argument
paths: ${LAYER_GLOBS}
applies_when: ${LAYER_GLOBS}
`,
    });
    expect(found["scope-argument"]).toEqual(["services/users/index.ts"]);
  });

  it("stays inert for required-scope-argument when only paths is overridden", () => {
    const { json } = run(
      fixture({
        "services/users/index.ts": OPTIONAL_SCOPE,
        ".shipwright/patterns/scope-argument.yml": `id: scope-argument
extends: shipwright/required-scope-argument
paths: ${LAYER_GLOBS}
`,
      }),
    );
    expect(json.notApplicable).toContain("scope-argument");
  });
});

describe("default patterns use generic names", () => {
  it("no-client-side-filtering reads response row names, not domain nouns", () => {
    const { json } = run(
      fixture({
        "src/tools/a.ts": `
res.items.filter(Boolean);
res.rows.slice(0, 5);
res.results.filter(Boolean);
res.records.filter(Boolean);
board.tasks.filter(Boolean);
`,
      }),
    );
    const found = (json.patterns as { id: string; new: Hit[] }[]).find(
      (p) => p.id === "shipwright/no-client-side-filtering",
    );
    expect(found?.new.map((v) => v.snippet)).toEqual([
      "res.items.filter(Boolean);",
      "res.records.filter(Boolean);",
      "res.results.filter(Boolean);",
      "res.rows.slice(0, 5);",
    ]);
  });
});
