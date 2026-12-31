import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "environments-preview-verdict.ts");
const TASKS = [
  { id: "environments-lockfile-widgets-2026-W48", description: "lock" },
  {
    id: "environments-preview-environment-widgets-2026-W48",
    description: "finding\n\n**Goal:** g",
    kind: "prd",
    status: "pending",
    hitl: true,
  },
];

let root: string;
const at = (name: string) => join(root, name);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "env-verdict-"));
  writeFileSync(at("tasks.json"), JSON.stringify(TASKS));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function cli(verdict: unknown) {
  writeFileSync(at("verdict.json"), JSON.stringify(verdict));
  return Bun.spawnSync([
    "bun",
    SCRIPT,
    "--repo",
    "acme/widgets",
    "--root",
    root,
    "--tasks",
    at("tasks.json"),
    "--verdict",
    at("verdict.json"),
  ]);
}
const tasks = () => JSON.parse(readFileSync(at("tasks.json"), "utf8"));

describe("environments-preview-verdict CLI", () => {
  it("rewrites only the preview task in the tasks file", () => {
    const r = cli({ verdict: "gap", missing: "nothing starts the app" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("gap");
    const [lock, preview] = tasks();
    expect(lock).toEqual(TASKS[0]);
    expect(preview.description).toBe(
      "finding\n\n**What is missing:** nothing starts the app\n\n**Goal:** g",
    );
  });

  it("writes nothing when the verdict is refused", () => {
    const r = cli({
      verdict: "met",
      reason: "r",
      starts: "s",
      tests: "t",
      proof: { workflow: ".github/workflows/ci.yml", job: "boot" },
    });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("no such workflow file");
    expect(tasks()).toEqual(TASKS);
  });

  it("exits 2 on a usage error", () => {
    expect(Bun.spawnSync(["bun", SCRIPT]).exitCode).toBe(2);
  });
});
