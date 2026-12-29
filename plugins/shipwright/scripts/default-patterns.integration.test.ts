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
  "shipwright/privileged-role-names",
  "shipwright/required-scope-argument",
  "shipwright/role-comparisons",
];
/** Defaults whose hits are candidates for the agent to judge. */
const CANDIDATES = [
  "shipwright/client-factory",
  "shipwright/constant-time-secrets",
  "shipwright/privileged-role-names",
  "shipwright/role-comparisons",
];

describe("default patterns on fixtures", () => {
  it("are inert on a repo without the layout", () => {
    const { code, json } = run(
      fixture({ "src/index.ts": 'import { db } from "./db";\neval(1);\n' }),
    );
    expect(code).toBe(0);
    expect(json.patternsDeclared).toBe(ALL.length - CANDIDATES.length);
    expect([...json.notApplicable].sort()).toEqual(ALL);
    expect(json.patterns).toEqual([]);
    expect(json.candidates).toEqual([]);
    expect(json.totals).toEqual({
      new: 0,
      known: 0,
      stale: 0,
      exempted: 0,
      staleExemptions: 0,
      candidates: 0,
    });
  });

  it("flag violations on a repo with the layout", () => {
    const { code, json } = run(
      fixture({
        "src/routes/users.ts":
          'import { prisma } from "../db/client";\nif (user.isAdmin()) {}\nif (user.role === "admin") {}\n',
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
    expect(by["shipwright/config-format"]).toBe(1);
    const hits = Object.fromEntries(
      json.candidates.map((p: { id: string; hits: unknown[] }) => [
        p.id,
        p.hits.length,
      ]),
    );
    expect(hits["shipwright/client-factory"]).toBe(2);
    expect(hits["shipwright/role-comparisons"]).toBe(1);
    // Every other default applies; this fixture plants none of their violations.
    for (const id of ALL)
      expect(CANDIDATES.includes(id) ? hits[id] : by[id]).toBeDefined();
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
  "src/services/grant.ts": `
export const caller = { name: "ci", scope: "*" };
export const reader = { name: "ci", scope: "tasks:read" };
`,
  "src/routes/api.test.ts": `
app.get("/in-a-test", (c) => c.json({}));
console.log(token === expected, token);
`,
};

type Hit = { file: string; snippet: string };
type PatternResult = { id: string; principle?: string; new: Hit[] };
type CandidateResult = { id: string; hits: Hit[] };

/** New enforced hits and candidate hits, by pattern id. */
const securityHits = (json: {
  patterns: PatternResult[];
  candidates: CandidateResult[];
}) =>
  Object.fromEntries([
    ...json.patterns.map((p) => [p.id, p.new.map((v) => v.snippet)]),
    ...json.candidates.map((p) => [p.id, p.hits.map((v) => v.snippet)]),
  ]);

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
    expect(found["shipwright/privileged-role-names"]).toEqual([
      'export const caller = { name: "ci", scope: "*" };',
    ]);
    const candidateIds = json.candidates.map((p: { id: string }) => p.id);
    expect(candidateIds).toContain("shipwright/constant-time-secrets");
    expect(candidateIds).toContain("shipwright/privileged-role-names");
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
    const ids = out.findings.map((f) => f.patternId);
    expect(ids).toContain("shipwright/default-deny-routes");
    // Candidates are not findings.
    expect(ids).not.toContain("shipwright/constant-time-secrets");
  });
});

const only = (json: { patterns: PatternResult[] }) =>
  Object.fromEntries(
    json.patterns
      .filter((p) => p.new.length > 0)
      .map((p) => [p.id, p.new.map((v) => v.file)]),
  );
const candidateFiles = (json: { candidates: CandidateResult[] }) =>
  Object.fromEntries(
    json.candidates.map((p) => [p.id, p.hits.map((v) => v.file)]),
  );

describe("moved defaults: a candidate passes, an enforced hit still fails", () => {
  it("constant-time-secrets: a candidate, enforced again by kind: enforce", () => {
    const files = {
      "src/middleware/token.ts":
        "export const f = (token: string, x: string) => token === x;\n",
    };
    const plain = run(fixture(files));
    expect(plain.code).toBe(0);
    expect(
      candidateFiles(plain.json)["shipwright/constant-time-secrets"],
    ).toEqual(["src/middleware/token.ts"]);
    const strict = run(
      fixture({
        ...files,
        ".shipwright/patterns/compare.yml":
          "id: compare\nextends: shipwright/constant-time-secrets\nkind: enforce\n",
      }),
    );
    expect(strict.code).toBe(1);
    expect(only(strict.json)).toEqual({ compare: ["src/middleware/token.ts"] });
  });

  it("client-factory: a candidate, enforced again by kind: enforce", () => {
    const files = {
      "src/clients/github.ts": "export const x = 1;\n",
      "src/services/s.ts": "const c = new Octokit({});\n",
    };
    const plain = run(fixture(files));
    expect(plain.code).toBe(0);
    expect(candidateFiles(plain.json)["shipwright/client-factory"]).toEqual([
      "src/services/s.ts",
    ]);
    const strict = run(
      fixture({
        ...files,
        ".shipwright/patterns/clients.yml":
          "id: clients\nextends: shipwright/client-factory\nkind: enforce\n",
      }),
    );
    expect(strict.code).toBe(1);
    expect(only(strict.json)).toEqual({ clients: ["src/services/s.ts"] });
  });

  it("role comparisons are candidates; a permission helper still fails authz-in-service", () => {
    const compare = run(
      fixture({ "src/routes/a.ts": 'if (msg.role === "user") {}\n' }),
    );
    expect(compare.code).toBe(0);
    expect(candidateFiles(compare.json)["shipwright/role-comparisons"]).toEqual(
      ["src/routes/a.ts"],
    );
    const helper = run(
      fixture({ "src/routes/a.ts": "if (hasRole(user, 'admin')) {}\n" }),
    );
    expect(helper.code).toBe(1);
    expect(only(helper.json)).toEqual({
      "shipwright/authz-in-service": ["src/routes/a.ts"],
    });
    const strict = run(
      fixture({
        "src/routes/a.ts": 'if (msg.role === "user") {}\n',
        ".shipwright/patterns/roles.yml":
          "id: roles\nextends: shipwright/role-comparisons\nkind: enforce\n",
      }),
    );
    expect(strict.code).toBe(1);
    expect(only(strict.json)).toEqual({ roles: ["src/routes/a.ts"] });
  });

  it("role names in app code are candidates; infrastructure grants still fail", () => {
    const app = run(
      fixture({
        "src/services/caller.ts": 'export const c = { scope: "*" };\n',
        "scripts/gen-roles.ts": 'export const r = "roles/owner";\n',
      }),
    );
    expect(app.code).toBe(0);
    expect(
      candidateFiles(app.json)["shipwright/privileged-role-names"],
    ).toEqual(["scripts/gen-roles.ts", "src/services/caller.ts"]);
    const infra = run(
      fixture({
        "infra/iam.tf": [
          'variable "role" {',
          '  description = "Never roles/owner; use roles/viewer"',
          "}",
          'resource "x" { role = "roles/owner" }',
          "",
        ].join("\n"),
        ".github/workflows/ci.yml": "permissions: write-all\n",
      }),
    );
    expect(infra.code).toBe(1);
    expect(only(infra.json)).toEqual({
      "shipwright/least-privilege-tokens": [
        ".github/workflows/ci.yml",
        "infra/iam.tf",
      ],
    });
    const lp = infra.json.patterns.find(
      (p: PatternResult) => p.id === "shipwright/least-privilege-tokens",
    );
    expect(lp.new.map((v: Hit) => v.snippet)).toEqual([
      "permissions: write-all",
      'resource "x" { role = "roles/owner" }',
    ]);
    const strict = run(
      fixture({
        "src/services/caller.ts": 'export const c = { scope: "*" };\n',
        ".shipwright/patterns/names.yml":
          "id: names\nextends: shipwright/privileged-role-names\nkind: enforce\n",
      }),
    );
    expect(strict.code).toBe(1);
    expect(only(strict.json)).toEqual({ names: ["src/services/caller.ts"] });
  });
});

/**
 * Run the defaults and map each pattern id to the files it reports, sorted:
 * new violations, or the hits of a candidate pattern.
 */
function reportedFiles(files: Record<string, string>) {
  const { json } = run(fixture(files));
  const hits: [string, Hit[]][] = [
    ...(json.patterns as { id: string; new: Hit[] }[]).map(
      (p): [string, Hit[]] => [p.id, p.new],
    ),
    ...(json.candidates as CandidateResult[]).map((p): [string, Hit[]] => [
      p.id,
      p.hits,
    ]),
  ];
  return Object.fromEntries(
    hits.map(([id, list]) => [
      id,
      [...new Set(list.map((v) => v.file))].sort(),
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
    ["privileged-role-names", 'export const t = { scope: "*" };\n'],
    ["role-comparisons", 'if (user.role === "admin") {}\n'],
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
