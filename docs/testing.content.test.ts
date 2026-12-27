import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8");

/** Names of `test*` scripts in package.json. */
export function packageTestScripts(json: string): string[] {
  return Object.keys(JSON.parse(json).scripts ?? {}).filter((n) => n.startsWith("test"));
}

/** Names of top-level `test*` tasks in a Taskfile (two-space-indented keys under `tasks:`). */
export function taskfileTestTasks(yml: string): string[] {
  const body = yml.split(/^tasks:\s*$/m)[1] ?? "";
  return [...body.matchAll(/^ {2}(test[\w:-]*):\s*$/gm)].map((m) => m[1]);
}

/** The connection variable a Prisma config passes to Migrate. */
export function prismaUrlVar(config: string): string | undefined {
  return config.match(/url:\s*process\.env\.(\w+)/)?.[1];
}

/** Names the doc does not mention (as a whole token). */
export function missingFrom(doc: string, names: string[]): string[] {
  return names.filter((n) => !new RegExp(`(^|[^\\w:-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w:-])`).test(doc));
}

describe("docs/testing.md drift guard", () => {
  const doc = read("docs/testing.md");

  it("mentions every test* script in package.json", () => {
    const names = packageTestScripts(read("package.json"));
    expect(names.length).toBeGreaterThan(0);
    expect(missingFrom(doc, names)).toEqual([]);
  });

  it("mentions every test* task in Taskfile.yml", () => {
    const names = taskfileTestTasks(read("Taskfile.yml"));
    expect(names.length).toBeGreaterThan(0);
    expect(missingFrom(doc, names)).toEqual([]);
  });

  it("shows how to migrate self-managed databases with the variables the Prisma configs read", () => {
    for (const dir of ["admin", "task-store"]) {
      const name = prismaUrlVar(read(`${dir}/prisma.config.ts`));
      expect(name).toBeDefined();
      expect(doc).toContain(`${name}=`);
      expect(doc).toContain(`bun run --cwd ${dir} db:migrate`);
    }
  });

  it("detects an undocumented script", () => {
    expect(missingFrom(doc, ["test:brand-new-script"])).toEqual(["test:brand-new-script"]);
  });

  it("is routed from the docs-refresher path hints", () => {
    const refresher = read("plugins/shipwright/agents/docs-refresher.md");
    const recipe = read("plugins/shipwright/references/doc-refresh-recipe.md");
    for (const p of ["scripts/test-integration-env*", "Taskfile.yml", ".github/workflows/ci.yml"]) {
      expect(recipe).toContain(p);
    }
    expect(refresher).toContain("Path hints");
    expect(refresher).toContain("docs/testing.md");
    // The plugin is repo-agnostic: the hint only applies when the doc is already a candidate.
    const hint = refresher.split("\n").find((l) => l.includes("**Path hints"));
    expect(hint).toBeDefined();
    expect(hint).toContain("`docs/testing.md` is in the candidate list");
    expect(hint).toContain("Never add a doc that is not in the candidate list");
    expect(recipe).toContain("Only when `docs/testing.md` already exists");
  });

  it("makes the recipe flag and fill undocumented test scripts", () => {
    const recipe = read("plugins/shipwright/references/doc-refresh-recipe.md");
    const [part1, part2] = recipe.split("## Part 2: Section Rewrite");
    // Part 1: an undocumented script/task is a staleness signal, so the run never ends with no_stale_refs.
    expect(part1).toContain(
      "mark it stale when a `test*` script in `package.json` or a top-level `test*` task in `Taskfile.yml` is not mentioned in the doc",
    );
    expect(part1).toContain("undocumented script: <name>");
    // Part 2: the rewrite adds the missing entries.
    expect(part2).toContain("### Special case: `docs/testing.md` undocumented scripts");
    expect(part2).toContain("add an entry for that script or task");
  });
});
