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

/** A Prisma value import in a handler. */
const HANDLER_VIOLATION = 'import { PrismaClient } from "@prisma/client";\n';

type Result = { id: string; new: unknown[]; stale: unknown[] };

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
      const ran = (out.patterns as Result[]).map((p) => p.id);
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
      // Handler files outside routes/ and handlers/: the handler override
      // reaches them; a non-handler file in the same directory is spared.
      "admin/src/coding/admin-ui-coding.ts": HANDLER_VIOLATION,
      "metrics/src/api.ts": HANDLER_VIOLATION,
      "admin/src/coding/adherence.ts": HANDLER_VIOLATION,
    });
    const { code, out } = run(repo);
    expect(code).toBe(1);
    const found = Object.fromEntries(
      (out.patterns as Result[])
        .filter((p) => REPO_IDS.includes(p.id))
        .map((p) => [
          p.id,
          (p.new as { file: string }[]).map((v) => v.file).sort(),
        ]),
    );
    expect(found).toEqual({
      "handler-layering": [
        "admin/src/coding/admin-ui-coding.ts",
        "metrics/src/api.ts",
      ],
      "mcp-tools-no-filter-or-page": ["mcp-server/src/tools/list.ts"],
      "read-service-scope-required": ["task-store/src/widget-read-service.ts"],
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
