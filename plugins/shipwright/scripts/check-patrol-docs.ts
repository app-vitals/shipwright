#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/check-patrol-docs.ts
 *
 * Local pre-commit check for docs/patrols/<patrol>.md, called by the entropy
 * and duplication skills before they commit a patrol doc. No task-store API:
 * the agent reads and writes repo files locally.
 *
 * Two jobs:
 *   1. validate  — hard cap of 150 lines; no count/summary-number tables; no
 *                  run-history or resolved-items section.
 *   2. material  — is the candidate materially different from the current
 *                  repo file? A timestamp-only change or a pure reorder is not,
 *                  so no docs PR is opened for it.
 *
 * Also exports renderPatrolDoc(), which fits any number of open items under
 * the cap and appends the overflow pointer line.
 *
 * Usage:
 *   bun plugins/shipwright/scripts/check-patrol-docs.ts <candidate.md> [current.md]
 *
 * Output: one JSON object { violations, materiallyChanged } on stdout.
 * Exit 0 → no violations; exit 1 → at least one violation.
 */

import { existsSync, readFileSync } from "node:fs";

export const MAX_LINES = 150;

export interface Violation {
  rule: "max-lines" | "count-table" | "run-history" | "resolved-items";
  message: string;
}

export interface CheckResult {
  violations: Violation[];
  materiallyChanged: boolean;
}

const HISTORY_HEADING =
  /^#{1,6}\s*(run[\s-]*history|history|previous runs?|past runs?|run log)\b/i;
const RESOLVED_HEADING = /^#{1,6}\s*(resolved|fixed|closed|completed)\b/i;
const TABLE_SEP = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
// Standalone metadata lines only (`Last updated: …`, `**Generated:** …`,
// `> As of …`). The lookahead rejects list items, so an open item titled
// "Generated files…" or "Updated deps…" still counts as content.
const TIMESTAMP_LINE =
  /^(?!\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s)\s*(?:[>*_\s]*)(last[\s-]*(updated|run|scanned|refreshed)|updated|generated|as of|scan(ned)? (at|on)|run (at|on))\b.*$/i;
const ISO_DATE =
  /\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?/g;

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

/**
 * A table is a count table when a header cell names a count-like column
 * (count/total/number of/#). Numeric data cells alone are not enough: a
 * `| File | Line |` table of open items legitimately holds bare numbers.
 */
function findCountTable(lines: string[]): boolean {
  for (let i = 1; i < lines.length; i++) {
    if (!TABLE_SEP.test(lines[i]) || !lines[i].includes("-")) continue;
    if (!lines[i - 1].includes("|")) continue;
    const headers = cells(lines[i - 1]).map((c) =>
      c.replace(/[*_`]/g, "").trim().toLowerCase(),
    );
    if (
      headers.some(
        (h) => h === "#" || /\b(counts?|totals?|number of)\b/.test(h),
      )
    )
      return true;
  }
  return false;
}

export function validatePatrolDoc(candidate: string): Violation[] {
  const lines = candidate.replace(/\n$/, "").split("\n");
  const violations: Violation[] = [];
  if (lines.length > MAX_LINES) {
    violations.push({
      rule: "max-lines",
      message: `max-lines: ${lines.length} lines exceeds the ${MAX_LINES}-line cap`,
    });
  }
  if (findCountTable(lines)) {
    violations.push({
      rule: "count-table",
      message:
        "count-table: summary/count-number tables belong in the task store run record",
    });
  }
  if (lines.some((l) => HISTORY_HEADING.test(l))) {
    violations.push({
      rule: "run-history",
      message:
        "run-history: run history belongs in the task store, not the repo doc",
    });
  }
  if (lines.some((l) => RESOLVED_HEADING.test(l))) {
    violations.push({
      rule: "resolved-items",
      message: "resolved-items: the doc lists open items only",
    });
  }
  return violations;
}

/** Normalised, order-independent content lines, with timestamps stripped. */
function contentLines(doc: string): string[] {
  return doc
    .split("\n")
    .filter((l) => !TIMESTAMP_LINE.test(l))
    .map((l) => l.replace(ISO_DATE, "").replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0)
    .sort();
}

export function isMaterialChange(
  current: string | null,
  candidate: string,
): boolean {
  if (current === null) return true;
  const a = contentLines(current);
  const b = contentLines(candidate);
  return a.length !== b.length || a.some((l, i) => l !== b[i]);
}

export function checkPatrolDoc(
  candidate: string,
  current: string | null,
): CheckResult {
  return {
    violations: validatePatrolDoc(candidate),
    materiallyChanged: isMaterialChange(current, candidate),
  };
}

// ─── Renderer ─────────────────────────────────────────────────────────────────

export interface PatrolItem {
  /** Lower number = higher priority. */
  priority: number;
  title: string;
  why: string;
  paths: string[];
  /** Optional indented sub-bullets rendered under the item (each counts toward the line cap). */
  details?: string[];
}

export function renderPatrolDoc(opts: {
  title: string;
  items: PatrolItem[];
  maxLines?: number;
}): string {
  const cap = opts.maxLines ?? MAX_LINES;
  const sorted = [...opts.items].sort((a, b) => a.priority - b.priority);
  const render = (it: PatrolItem): string[] => [
    `- **${it.title}** — ${it.why} (${it.paths.map((p) => `\`${p}\``).join(", ")})`,
    ...(it.details ?? []).map((d) => `  - ${d}`),
  ];
  const header = [
    `# ${opts.title}`,
    "",
    "Open items, highest priority first.",
    "",
  ];
  const rendered = sorted.map(render);
  const total = rendered.reduce((n, r) => n + r.length, 0);
  // Reserve 2 lines (blank + pointer) in case of overflow.
  const budget = header.length + total <= cap ? Infinity : cap - header.length - 2;
  const lines = [...header];
  let used = 0;
  let shown = 0;
  for (const r of rendered) {
    if (used + r.length > budget) break;
    lines.push(...r);
    used += r.length;
    shown++;
  }
  const rest = sorted.length - shown;
  if (rest > 0) {
    lines.push(
      "",
      `The remaining ${rest} open items are tracked in the fix tasks.`,
    );
  }
  return lines.join("\n") + "\n";
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const [candidatePath, currentPath] = process.argv.slice(2);
  if (!candidatePath) {
    console.error("usage: check-patrol-docs.ts <candidate.md> [current.md]");
    process.exit(2);
  }
  const candidate = readFileSync(candidatePath, "utf8");
  const current =
    currentPath && existsSync(currentPath)
      ? readFileSync(currentPath, "utf8")
      : null;
  const result = checkPatrolDoc(candidate, current);
  console.log(JSON.stringify(result));
  process.exit(result.violations.length > 0 ? 1 : 0);
}
