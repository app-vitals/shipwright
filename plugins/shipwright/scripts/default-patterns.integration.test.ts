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
