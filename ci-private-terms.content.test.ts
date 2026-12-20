/** Guards the private-terms CI wiring. Lives at repo root: bun test skips dot-directories. */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const read = (rel: string) => readFileSync(join(resolve(import.meta.dir), rel), "utf8");

describe("private-terms CI wiring", () => {
  const ci = read(".github/workflows/ci.yml");
  it("reruns on PR edits and never uses pull_request_target", () => {
    expect(ci).toContain("types: [opened, synchronize, reopened, edited]");
    expect(ci).not.toContain("pull_request_target");
  });
  it("runs inside the required job via env, not interpolated shell", () => {
    expect(ci).toContain('name: lint / typecheck / test');
    const step = ci.slice(ci.indexOf("- name: Check private terms"));
    const block = step.slice(0, step.indexOf("\n\n"));
    expect(block).toContain("PRIVATE_TERMS: ${{ secrets.PRIVATE_TERMS }}");
    expect(block).toContain("PR_TITLE: ${{ github.event.pull_request.title }}");
    expect(block).toContain("task check-private-terms");
    expect(block).not.toMatch(/run:.*\$\{\{/);
    expect(ci).not.toMatch(/set -x|xtrace/);
  });
  it("instructions carry the guidance and no longer call the repo private", () => {
    expect(read("CLAUDE.md")).not.toContain("private today");
    for (const f of [
      "CLAUDE.md",
      "plugins/shipwright/skills/plan-session/SKILL.md",
      "plugins/shipwright/skills/dev-task/SKILL.md",
    ]) {
      expect(read(f)).toContain("before pushing");
    }
  });
});
