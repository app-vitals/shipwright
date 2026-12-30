/**
 * The entropy scan's knip step is prompt-only: a knip failure must not read as
 * "nothing found", and only confirmed candidates may become findings.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** The text from `start` up to `end`, ignoring where the prose wraps. */
const between = (md: string, start: string, end: string) => {
  const from = md.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  const to = md.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return md.slice(from, to).replace(/\s+/g, " ");
};

for (const base of ["skills", "codex/skills"]) {
  describe(`${base}: entropy-scan dead exports from knip`, () => {
    const scan = readFileSync(
      join(ROOT, base, "entropy-scan/SKILL.md"),
      "utf-8",
    );
    const step = between(scan, "### Dead exports from knip", "\n### Search");
    const ok = between(scan, "\n- `ok` —", "\n- `failed` —");
    const failed = between(scan, "\n- `failed` —", "\n- `not_applicable`");
    const rest = between(scan, "\n- `not_applicable`", "\n### Search");

    it("keeps the search for unreferenced_files", () => {
      expect(step).toContain("`unreferenced_files` always uses the search");
    });

    it("drops candidates with a dynamic, config or script use", () => {
      expect(ok).toContain("Drop a candidate that has any of these uses");
      for (const use of ["dynamic", "config", "script"])
        expect(ok).toContain(`- **${use}:**`);
    });

    it("turns only confirmed candidates into findings", () => {
      expect(ok).toContain("They are not findings yet");
      expect(ok).toContain("Only confirmed candidates become findings");
    });

    it("copies the skipped rules of an ok result to the handoff", () => {
      expect(ok).toContain("Copy the result's own `skippedRules`");
      expect(ok).toContain("do not search for them instead");
    });

    it("skips the rule when candidates remain unchecked", () => {
      expect(ok).toContain(
        "If unchecked candidates remain, or confirmation cannot finish, add `dead_exports` to the handoff's `skippedRules`",
      );
    });

    it("searches for dead exports when knip is not applicable", () => {
      expect(rest).toContain(
        "- `not_applicable` (not a JS/TS repo) — search as below.",
      );
    });

    it("treats a script error or unexpected output as failed", () => {
      expect(rest).toContain(
        "If the script itself exits non-zero or prints something else, treat it as `failed`.",
      );
    });

    it("records a failure and never falls back to search", () => {
      expect(failed).toContain("`skippedRules`");
      expect(failed).toContain("set `knipError`");
      expect(failed).toContain("do **not** fall back to searching");
    });
  });
}
