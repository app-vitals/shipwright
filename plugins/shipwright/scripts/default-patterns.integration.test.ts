import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mapPatternFindings } from "./pattern-findings.ts";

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
  "shipwright/authz-in-service",
  "shipwright/client-factory",
  "shipwright/config-format",
  "shipwright/constant-time-secrets",
  "shipwright/default-deny-routes",
  "shipwright/layering",
  "shipwright/least-privilege-tokens",
  "shipwright/no-client-side-filtering",
  "shipwright/no-secrets-in-logs",
  "shipwright/required-scope-argument",
];

describe("default patterns on fixtures", () => {
  it("are inert on a repo without the layout", () => {
    const { code, json } = run(
      fixture({ "src/index.ts": 'import { db } from "./db";\neval(1);\n' }),
    );
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(10);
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
        "src/routes/users.ts":
          'import { prisma } from "../db/client";\nif (user.isAdmin()) {}\n',
        "src/services/users.ts":
          "export function listUsers(scope?: Scope) {}\n",
        "src/tools/search.ts": "return res.items.filter((i) => i.ok);\n",
        "src/clients/github.ts": "export const x = 1;\n",
        "src/handlers/h.ts":
          "const c = new Octokit({});\nheaders: { Authorization: `Bearer TOKEN` }\n",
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
    expect(by["shipwright/layering"]).toBe(1);
    expect(by["shipwright/authz-in-service"]).toBe(1);
    expect(by["shipwright/required-scope-argument"]).toBe(1);
    expect(by["shipwright/no-client-side-filtering"]).toBe(1);
    expect(by["shipwright/client-factory"]).toBe(2);
    expect(by["shipwright/config-format"]).toBe(1);
    // Every other default applies; this fixture plants none of their violations.
    for (const id of ALL) expect(by[id]).toBeDefined();
    expect(json.notApplicable).toEqual([]);
  });
});

/** One violation of each security default next to its compliant counterpart. */
const SECURITY_FILES: Record<string, string> = {
  "src/routes/api.ts": `
import { timingSafeEqual } from "node:crypto";
export const app = new Hono();
app.get("/health", (c) => c.json({ ok: true }));
app.get("/open", (c) => c.json({}));
app.get("/webhooks/in", (c) => c.json({}));
app.use("*", requireAuth);
app.get("/guarded", (c) => c.json({}));
`,
  "src/middleware/token.ts": `
export const unsafe = (token: string, expected: string) => token === expected;
export const safe = (token: Buffer, expected: Buffer) =>
  timingSafeEqual(token, expected);
export const paged = (pageToken: string, last: string) => pageToken === last;
export const flagged = (cursorToken: string, last: string) => cursorToken === last;
`,
  "src/services/audit.ts": `
export function audit(token: string) {
  console.log("auth failed", token);
  console.log("auth failed", redact(token), token.length);
}
`,
  ".github/workflows/ci.yml": `
# permissions: write-all would be too broad
permissions: write-all
jobs:
  a:
    permissions:
      contents: read
`,
  "src/routes/api.test.ts": `
app.get("/in-a-test", (c) => c.json({}));
console.log(token === expected, token);
`,
};

type Hit = { file: string; snippet: string };
type PatternResult = { id: string; principle?: string; new: Hit[] };

const securityHits = (json: { patterns: PatternResult[] }) =>
  Object.fromEntries(
    json.patterns.map((p) => [p.id, p.new.map((v) => v.snippet)]),
  );

describe("default security patterns on a fixture repo", () => {
  it("each flags its violation and spares the compliant case", () => {
    const { code, json } = run(fixture(SECURITY_FILES));
    expect(code).toBe(1);
    const found = securityHits(json);
    expect(found["shipwright/default-deny-routes"]).toEqual([
      'app.get("/open", (c) => c.json({}));',
      'app.get("/webhooks/in", (c) => c.json({}));',
    ]);
    // `===` is flagged; crypto.timingSafeEqual is not.
    expect(found["shipwright/constant-time-secrets"]).toEqual([
      "export const flagged = (cursorToken: string, last: string) => cursorToken === last;",
      "export const unsafe = (token: string, expected: string) => token === expected;",
    ]);
    expect(found["shipwright/no-secrets-in-logs"]).toEqual([
      'console.log("auth failed", token);',
    ]);
    expect(found["shipwright/least-privilege-tokens"]).toEqual([
      "permissions: write-all",
    ]);
  });

  it("takes the allowlists from a repo override that extends the default", () => {
    const { json } = run(
      fixture({
        ...SECURITY_FILES,
        ".shipwright/patterns/routes.yml": `id: routes
extends: shipwright/default-deny-routes
detector:
  public: ["GET /health", "GET /webhooks/*"]
`,
        ".shipwright/patterns/compare.yml": `id: compare
extends: shipwright/constant-time-secrets
detector:
  allow: [pageToken, cursorToken]
`,
      }),
    );
    const found = securityHits(json);
    expect(found.routes).toEqual(['app.get("/open", (c) => c.json({}));']);
    expect(found.compare).toEqual([
      "export const unsafe = (token: string, expected: string) => token === expected;",
    ]);
    expect(found["shipwright/default-deny-routes"]).toBeUndefined();
  });

  it("honours the logging and least-privilege allowlists from a repo override", () => {
    const { json } = run(
      fixture({
        ...SECURITY_FILES,
        ".shipwright/patterns/logs.yml": `id: logs
extends: shipwright/no-secrets-in-logs
detector:
  allow: [token]
`,
        ".shipwright/patterns/grants.yml": `id: grants
extends: shipwright/least-privilege-tokens
detector:
  allow: ["^permissions: write-all$"]
`,
      }),
    );
    const found = securityHits(json);
    expect(found.logs).toEqual([]);
    expect(found.grants).toEqual([]);
  });

  it("reports the linked principles through pattern-findings", () => {
    const { json } = run(fixture(SECURITY_FILES));
    const out = mapPatternFindings(json);
    expect(out.linkedPrinciples).toEqual([
      "authn_authz_boundary",
      "least_privilege_tokens",
      "secrets_in_logs",
    ]);
    expect(
      out.findings.map((f) => f.patternId).filter((id) => ALL.includes(id)),
    ).toContain("shipwright/constant-time-secrets");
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
const testShapes = (dir: string, ext: string) => [
  `${dir}/a.test.${ext}`,
  `${dir}/a.spec.${ext}`,
  `${dir}/a.fixtures.${ext}`,
  `${dir}/__tests__/a.${ext}`,
  `${dir}/__mocks__/a.${ext}`,
  `${dir}/test/a.${ext}`,
  `${dir}/tests/a.${ext}`,
  `${dir}/test-helpers/a.${ext}`,
  `${dir}/test-support/a.${ext}`,
  `${dir}/e2e/a.${ext}`,
  `${dir}/fixtures/a.${ext}`,
  `test-support/${dir}/a.${ext}`,
];

const CLIENT = "export const db = new PrismaClient();\n";
const OPTIONAL_SCOPE = "export function listUsers(scope?: Scope) {}\n";

describe("default production-code patterns skip test files", () => {
  it.each([
    ["authz-in-service", "src/routes", "if (user.isAdmin()) {}\n"],
    ["layering", "src/routes", 'import { db } from "../db";\n'],
    ["client-factory", "src/tools", CLIENT],
    ["no-client-side-filtering", "src/tools", "res.items.filter(Boolean);\n"],
    ["required-scope-argument", "src/repositories", OPTIONAL_SCOPE],
  ])("%s reports the source file only", (id, dir, body) => {
    const found = reportedFiles({
      // Makes client-factory applicable.
      "src/clients/a.ts": "export const x = 1;\n",
      ...same([`${dir}/real.ts`, ...testShapes(dir, "ts")], body),
    });
    expect(found[`shipwright/${id}`]).toEqual([`${dir}/real.ts`]);
  });
});

describe("default security patterns skip test files and test support", () => {
  it.each([
    ["default-deny-routes", 'app.get("/open", (c) => c.json({}));\n'],
    ["constant-time-secrets", "export const a = token === expected;\n"],
    ["no-secrets-in-logs", 'console.log("auth failed", token);\n'],
    ["least-privilege-tokens", 'export const t = { scope: "*" };\n'],
  ])("%s reports the source file only", (id, body) => {
    const found = reportedFiles(
      same(
        [
          "src/routes/real.ts",
          "src/routes/test-support.ts",
          ...["ts", "tsx", "js"].flatMap((e) => testShapes("src/routes", e)),
        ],
        body,
      ),
    );
    expect(found[`shipwright/${id}`]).toEqual([
      "src/routes/real.ts",
      "src/routes/test-support.ts",
    ]);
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
  it.each([
    ["client-factory", CLIENT],
    ["required-scope-argument", OPTIONAL_SCOPE],
  ])("%s reports service-layer files, not whole services", (id, body) => {
    const found = reportedFiles({
      "src/clients/a.ts": "export const x = 1;\n",
      ...same([...WHOLE_SERVICES, ...SERVICE_LAYER], body),
    });
    expect(found[`shipwright/${id}`]).toEqual(SERVICE_LAYER);
  });

  it("still reads the other layer folders inside a whole service", () => {
    const found = reportedFiles({
      "services/api/src/client.ts": "export const x = 1;\n",
      "services/api/src/routes/users.ts": CLIENT,
    });
    expect(found["shipwright/client-factory"]).toEqual([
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

  it("reads layer subfolders for client-factory when only paths is overridden", () => {
    const found = reportedFiles({
      "src/clients/a.ts": "export const x = 1;\n",
      "services/users/index.ts": CLIENT,
      ".shipwright/patterns/clients.yml": `id: clients
extends: shipwright/client-factory
paths: ["services/**/*.ts"]
`,
    });
    expect(found.clients).toEqual(["services/users/index.ts"]);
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
    const found = securityHits(json)["shipwright/no-client-side-filtering"];
    expect(found).toEqual([
      "res.items.filter(Boolean);",
      "res.records.filter(Boolean);",
      "res.results.filter(Boolean);",
      "res.rows.slice(0, 5);",
    ]);
  });
});
