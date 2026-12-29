import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = import.meta.dir;
const CLI = join(ROOT, "plugins/shipwright/scripts/pattern-check.ts");
const PATTERNS = join(ROOT, ".shipwright/patterns");
/** The integration layer's hard cap; the real-tree scan outgrows bun's 5 s. */
const SCAN_TIMEOUT_MS = 10_000;

/** An inline role comparison: a candidate in a handler file. */
const ROLE_COMPARISON = 'export const m = (p) => p.role === "owner";\n';

/** A Prisma value import plus an inline role check: breaks both handler rules. */
const HANDLER_VIOLATION =
  'import { PrismaClient } from "@prisma/client";\nexport const g = (u) => isAdmin(u);\n';

type Result = { id: string; new: unknown[]; stale: unknown[] };
type Candidate = { id: string; hits: { file: string }[] };

/** Ids of the patterns this repo declares in .shipwright/patterns. */
const REPO_IDS = readdirSync(PATTERNS)
  .filter((f) => f.endsWith(".yml"))
  .map((f) => f.slice(0, -".yml".length))
  .sort();

/** No --defaults: the runner finds the bundled default patterns itself. */
function run(repo: string) {
  const r = Bun.spawnSync(["bun", CLI, "--repo", repo], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: SCAN_TIMEOUT_MS,
  });
  return { code: r.exitCode, out: JSON.parse(r.stdout.toString()) };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A temp repo holding this repo's pattern files (no baselines) plus `files`. */
function fixture(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "shipwright-patterns-"));
  dirs.push(d);
  mkdirSync(join(d, ".shipwright/patterns"), { recursive: true });
  for (const id of REPO_IDS)
    copyFileSync(
      join(PATTERNS, `${id}.yml`),
      join(d, ".shipwright/patterns", `${id}.yml`),
    );
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(d, rel)), { recursive: true });
    writeFileSync(join(d, rel), body);
  }
  return d;
}

describe("shipwright's own patterns", () => {
  describe("on the real tree", () => {
    // One scan shared by both tests; skipped when `-t` filters them both out.
    let scan: ReturnType<typeof run>;
    beforeAll(() => {
      scan = run(ROOT);
    }, SCAN_TIMEOUT_MS);

    it("pattern-check passes: no new and no stale violations", () => {
      const { code, out } = scan;
      const bad = (out.patterns ?? []).flatMap((p: Result) =>
        [...p.new, ...p.stale].map((v) => ({ id: p.id, v })),
      );
      expect(out.errors).toBeUndefined();
      expect(bad).toEqual([]);
      expect(code).toBe(0);
    });

    it("every repo pattern applies to this repo (none is inert)", () => {
      const { out } = scan;
      const ran = [
        ...(out.patterns as Result[]),
        ...(out.candidates as Candidate[]),
      ].map((p) => p.id);
      expect(REPO_IDS.length).toBeGreaterThan(0);
      expect(
        out.notApplicable.filter((id: string) => REPO_IDS.includes(id)),
      ).toEqual([]);
      expect(REPO_IDS.filter((id) => !ran.includes(id))).toEqual([]);
    });
  });

  it("every repo pattern flags a planted violation and spares its home", () => {
    const repo = fixture({
      // Canonical home: defines both single-home symbols, must not be flagged.
      "task-store/src/task-state.ts":
        "export function classifyTaskState() {}\nexport function bucketTaskColumn() {}\n",
      // One violation per repo pattern.
      "mcp-server/src/tools/list.ts":
        "export const f = (res) => res.items.filter((i) => i.ok);\n",
      "task-store/src/widget-read-service.ts":
        "export function listWidgets(scope?: AccountScope) {}\n",
      "admin/src/board.ts": "export function bucketTaskColumn() {}\n",
      "agent/src/state.ts": "export const classifyTaskState = () => 0;\n",
      "metrics/src/jobs.ts": "const c = new HttpTaskStoreClient(url);\n",
      "admin/src/provision.ts":
        "const c = new HttpTaskStoreProvisioningClient(url, token);\n",
      "mcp-server/src/reader.ts": "const r = new TaskStoreReader(config);\n",
      // Handler files outside routes/ and handlers/: both handler overrides
      // reach them; a non-handler file in the same directory is spared.
      "admin/src/coding/admin-ui-coding.ts": HANDLER_VIOLATION,
      "metrics/src/api.ts": HANDLER_VIOLATION,
      "admin/src/coding/adherence.ts": `${HANDLER_VIOLATION}${ROLE_COMPARISON}`,
      // A role comparison in a handler is a candidate for the agent to judge.
      "metrics/src/export-routes.ts": ROLE_COMPARISON,
      // An undeclared route is flagged; a declared public one and a router
      // listed as mounted behind auth are spared.
      "admin/src/planted-route.ts":
        'app.get("/public/tasks", h);\napp.get("/planted", h);\n',
      "task-store/src/routes/tasks.ts": 'app.get("/mounted", h);\n',
      // A wildcard scope grant.
      "agent/src/grant.ts": 'export const caller = { scope: "*" };\n',
      // A secret compared with ===; the allowed CI signature is spared.
      "agent/src/compare.ts":
        "export const f = (token: string, x: string) => token === x;\n",
      "agent/src/ci.ts":
        "export const g = (ciFailureSignature: string, x: string) => ciFailureSignature === x;\n",
    });
    const { code, out } = run(repo);
    expect(code).toBe(1);
    const hits = [
      ...(out.patterns as Result[]).map((p) => ({
        id: p.id,
        files: p.new as { file: string }[],
      })),
      ...(out.candidates as Candidate[]).map((p) => ({
        id: p.id,
        files: p.hits,
      })),
    ];
    const found = Object.fromEntries(
      hits
        .filter((p) => REPO_IDS.includes(p.id))
        .map((p) => [p.id, p.files.map((v) => v.file).sort()]),
    );
    // Candidates never fail the check; these are the ones judged by the agent.
    expect(
      (out.candidates as Candidate[])
        .map((p) => p.id)
        .filter((id) => REPO_IDS.includes(id))
        .sort(),
    ).toEqual([
      "handler-role-comparisons",
      "privileged-role-names",
      "secret-compare-constant-time",
    ]);
    expect(found).toEqual({
      "handler-authz-in-service": [
        "admin/src/coding/admin-ui-coding.ts",
        "metrics/src/api.ts",
      ],
      "handler-layering": [
        "admin/src/coding/admin-ui-coding.ts",
        "metrics/src/api.ts",
      ],
      "handler-role-comparisons": ["metrics/src/export-routes.ts"],
      "mcp-tools-no-filter-or-page": ["mcp-server/src/tools/list.ts"],
      "privileged-role-names": ["agent/src/grant.ts"],
      "read-service-scope-required": ["task-store/src/widget-read-service.ts"],
      "route-default-deny": ["admin/src/planted-route.ts"],
      "secret-compare-constant-time": ["agent/src/compare.ts"],
      "task-column-bucket-single-home": ["admin/src/board.ts"],
      "task-state-classify-single-home": ["agent/src/state.ts"],
      "task-store-client-factory": [
        "admin/src/provision.ts",
        "mcp-server/src/reader.ts",
        "metrics/src/jobs.ts",
      ],
    });
    expect(Object.keys(found).sort()).toEqual(REPO_IDS);
  });
});
