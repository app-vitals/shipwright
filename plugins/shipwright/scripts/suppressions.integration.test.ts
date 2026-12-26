/**
 * plugins/shipwright/scripts/suppressions.integration.test.ts
 *
 * The `bun suppressions.ts <file>` validate CLI on real files: it covers both
 * the CVE `suppressions` list and `patternExemptions`.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "suppressions.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function validate(text: string) {
  const d = mkdtempSync(join(tmpdir(), "suppressions-cli-"));
  dirs.push(d);
  const file = join(d, "suppressions.yml");
  writeFileSync(file, text);
  const r = Bun.spawnSync(["bun", CLI, file], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    out: r.stdout.toString(),
    err: r.stderr.toString(),
  };
}

const ENTRY = `patternExemptions:
  - pattern: no-eval
    file: src/a.ts
    snippet: eval(input);
    status: false_positive
    reason: Sandboxed input
    addedBy: dave
    date: 2026-01-01
`;

describe("suppressions.ts validate CLI", () => {
  it("counts both lists", () => {
    const { code, out } = validate(ENTRY);
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      entries: 0,
      expired: 0,
      patternExemptions: 1,
      expiredPatternExemptions: 0,
    });
  });

  it("reports the problems of both lists at once", () => {
    const { code, err } = validate(
      `suppressions:\n  - rule: nope\n${ENTRY.replace("    reason: Sandboxed input\n", "")}`,
    );
    expect(code).toBe(1);
    expect(err).toContain('suppressions[0]: unknown rule "nope"');
    expect(err).toContain("patternExemptions[0]: reason is required");
  });

  it("reports a YAML syntax error once", () => {
    const { code, err } = validate("suppressions: [\n");
    expect(code).toBe(1);
    expect(err.match(/YAML parse error/g)).toHaveLength(1);
  });
});
