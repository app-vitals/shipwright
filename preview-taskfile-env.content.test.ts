import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const taskfile = readFileSync(`${import.meta.dir}/Taskfile.yml`, "utf8");

describe("Taskfile preview env loading", () => {
  test("never sources or dot-includes a preview env file", () => {
    for (const line of taskfile.split("\n")) {
      expect(line).not.toMatch(/(^|[\s;&|(])(source|\.)\s+["']?\{\{\.?\s*\.?ENV_FILE/);
      expect(line).not.toMatch(/(^|[\s;&|(])(source|\.)\s+["']?[^\s"']*\.env\b/);
    }
  });

  test("preview:canary and preview:e2e use the literal loader", () => {
    for (const name of ["preview:canary", "preview:e2e"]) {
      const start = taskfile.indexOf(`\n  ${name}:`);
      expect(start).toBeGreaterThan(-1);
      const rest = taskfile.slice(start + 1);
      const end = rest.slice(1).search(/\n  \S[^\n]*:\n/);
      const block = end < 0 ? rest : rest.slice(0, end + 1);
      expect(block).toContain("scripts/run-with-env-file.ts");
    }
  });
});
