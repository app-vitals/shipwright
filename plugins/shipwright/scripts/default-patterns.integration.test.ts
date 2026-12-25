import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
    expect(json.patternsDeclared).toBe(6);
    expect([...json.notApplicable].sort()).toEqual(ALL);
    expect(json.patterns).toEqual([]);
    expect(json.totals).toEqual({ new: 0, known: 0, stale: 0 });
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
    expect(json.notApplicable).toEqual([]);
  });
});
