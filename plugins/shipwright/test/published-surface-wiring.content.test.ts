/**
 * The entropy skills must route dead_exports / unreferenced_files findings
 * through scripts/published-surface.ts: published surface is reported and never
 * queued, test imports count as use, and a script failure queues nothing.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8");
/** Ignore where the prose happens to wrap. */
const flat = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ");

/** The text of one `##` / `###` section, up to the next rule or heading. */
const section = (md: string, heading: string) => {
  const from = md.indexOf(heading);
  expect(from).toBeGreaterThan(-1);
  const end = md.indexOf("\n---\n", from);
  return md.slice(from, end === -1 ? md.length : end);
};

for (const base of ["skills", "codex/skills"]) {
  describe(`${base}: published surface gate`, () => {
    const scan = read(`${base}/entropy-scan/SKILL.md`);
    const fix = read(`${base}/entropy-fix/SKILL.md`);

    it("entropy-scan runs the script after suppressions and before writing", () => {
      const step = section(scan, "## Step 3.6: Published Surface");
      expect(step).toContain('scripts/published-surface.ts" filter');
      expect(step).toContain("dead_exports");
      expect(step).toContain("unreferenced_files");
      expect(step).toContain("publishedSurface");
      expect(scan.indexOf("## Step 3.6")).toBeGreaterThan(
        scan.indexOf("## Step 3.5"),
      );
      expect(scan.indexOf("## Step 3.6")).toBeLessThan(
        scan.indexOf("## Step 4:"),
      );
    });

    it("entropy-scan lists published surface in the report", () => {
      expect(section(scan, "## Step 4:")).toContain("## Published surface");
    });

    it("entropy-fix re-runs the script and never queues published surface", () => {
      const step = section(fix, "## Step 3.6: Published Surface");
      expect(step).toContain('scripts/published-surface.ts" filter');
      expect(step).toMatch(/never (queue|becomes? a task|creates? a task)/i);
      expect(fix.indexOf("## Step 3.6")).toBeLessThan(
        fix.indexOf("## Step 4:"),
      );
    });

    it("a script failure queues no deletion task in either skill", () => {
      for (const md of [scan, fix]) {
        const step = section(md, "## Step 3.6: Published Surface");
        expect(step).toMatch(/non-zero/);
        expect(flat(step)).toMatch(
          /drop every `dead_exports` and `unreferenced_files`/i,
        );
      }
    });
  });
}

for (const base of ["skills", "codex/skills"]) {
  it(`${base}: the scan counts test imports as use`, () => {
    const step = section(
      read(`${base}/entropy-scan/SKILL.md`),
      "## Step 3: Run the Scan",
    );
    expect(flat(step)).toContain("an import from a test file counts as use");
  });
}
