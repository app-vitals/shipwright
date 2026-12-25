import { describe, expect, it } from "bun:test";
import { join } from "node:path";

const ROOT = import.meta.dir;
const CLI = join(ROOT, "plugins/shipwright/scripts/pattern-check.ts");
const DEFAULTS = join(ROOT, "plugins/shipwright/references/patterns");

describe("shipwright's own patterns", () => {
  it("pattern-check passes: no new and no stale violations", () => {
    const r = Bun.spawnSync(
      ["bun", CLI, "--repo", ROOT, "--defaults", DEFAULTS],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = JSON.parse(r.stdout.toString());
    const bad = (out.patterns ?? []).flatMap(
      (p: { id: string; new: unknown[]; stale: unknown[] }) =>
        [...p.new, ...p.stale].map((v) => ({ id: p.id, v })),
    );
    expect(bad).toEqual([]);
    expect(r.exitCode).toBe(0);
  });
});
