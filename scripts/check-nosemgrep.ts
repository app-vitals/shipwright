/**
 * scripts/check-nosemgrep.ts
 *
 * Fails when a tracked file holds a Semgrep ignore comment that does not name a
 * rule id and give a reason. The one accepted form is
 *
 *   nosemgrep: <rule-id>[, <rule-id>] -- <reason>
 *
 * Semgrep itself also honours a bare `nosemgrep` (every rule, no reason), the
 * short `nosem` spelling and several separators, so anything Semgrep would read
 * as an ignore is checked. Markdown is prose and is not checked.
 *
 * CLI: `bun scripts/check-nosemgrep.ts` from the repo root (CI, `secret-scan`).
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface Violation {
  path: string;
  line: number;
  text: string;
}

const OWN_FILES = new Set([
  "scripts/check-nosemgrep.ts",
  "scripts/check-nosemgrep.unit.test.ts",
  "scripts/semgrep-cli.integration.test.ts",
]);

export const isExempt = (path: string): boolean =>
  /\.mdx?$/.test(path) || OWN_FILES.has(path);

// Semgrep only reads an ignore that follows a space, in any letter case.
const IGNORE = / nosem(?:grep)?/gi;
const NAMED = /^ nosemgrep: [\w.-]+(?:, ?[\w.-]+)* -- (.*)$/;
const COMMENT_CLOSERS = /(?:\*\/|-->)\s*\}?\s*$/;

function isNamedWithReason(fromMatch: string): boolean {
  const reason = NAMED.exec(fromMatch.trimEnd())?.[1];
  return /\w/.test(reason?.replace(COMMENT_CLOSERS, "") ?? "");
}

export function findViolations(path: string, content: string): Violation[] {
  return content.split("\n").flatMap((text, i) => {
    const bad = [...text.matchAll(IGNORE)].some(
      (m) => !isNamedWithReason(text.slice(m.index)),
    );
    return bad ? [{ path, line: i + 1, text: text.trim() }] : [];
  });
}

export function main(cwd = "."): number {
  const git = Bun.spawnSync(["git", "ls-files", "-z"], { cwd });
  if (git.exitCode !== 0) {
    console.error(git.stderr.toString());
    return 2;
  }
  const violations = git.stdout
    .toString()
    .split("\0")
    .filter((p) => p && !isExempt(p))
    .flatMap((p) => {
      // Skips symlinks, submodules and files deleted from the working tree.
      const file = join(cwd, p);
      if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
      return findViolations(p, readFileSync(file, "utf8"));
    });
  for (const v of violations) console.log(`${v.path}:${v.line}: ${v.text}`);
  if (violations.length === 0) return 0;
  console.log(
    "Semgrep ignore comments must read: nosemgrep: <rule-id> -- <reason>",
  );
  return 1;
}

if (import.meta.main) process.exit(main());
