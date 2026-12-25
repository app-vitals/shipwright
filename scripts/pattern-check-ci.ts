#!/usr/bin/env bun
/**
 * scripts/pattern-check-ci.ts
 *
 * CI wrapper around plugins/shipwright/scripts/pattern-check.ts. It runs the
 * same check() and parseArgs() and only changes how the result is reported:
 *
 *   - each new violation becomes a GitHub error annotation with file and line
 *   - each stale baseline entry becomes an error annotation (file, no line)
 *   - load or baseline errors become one error annotation each
 *   - a short markdown summary is appended to $GITHUB_STEP_SUMMARY when set
 *
 * Violation snippets come from the pull request's code, so every value that
 * reaches the log is escaped as a workflow command argument. Only lines that
 * start with `::` are commands, so escaping `%`, CR and LF keeps any snippet
 * text on the annotation line it belongs to.
 *
 *   bun scripts/pattern-check-ci.ts --repo . --defaults plugins/shipwright/references/patterns
 *
 * Read-only: --update-baseline and --init-baseline are refused.
 * Exit codes: 0 no new or stale violations; 1 new or stale violations;
 * 2 usage, pattern load or baseline error.
 */

import { appendFileSync } from "node:fs";
import {
  check,
  parseArgs,
} from "../plugins/shipwright/scripts/pattern-check.ts";
import { PatternError } from "../plugins/shipwright/scripts/patterns.ts";

export interface CheckedViolation {
  file: string;
  line: number;
  snippet: string;
}

export interface PatternResult {
  id: string;
  new: CheckedViolation[];
  known: CheckedViolation[];
  stale: { file: string; snippet: string }[];
}

/** The subset of pattern-check's JSON output this wrapper reads. */
export interface CheckOutput {
  patternsDeclared: number;
  patterns: PatternResult[];
  totals: { new: number; known: number; stale: number };
}

const MAX_SNIPPET = 200;
const TITLE = "pattern-check";

/** Escape message data for a workflow command. */
export function escapeData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escape a workflow command property value (also `:` and `,`). */
export function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function errorCommand(props: [string, string][], message: string): string {
  const p = props.map(([k, v]) => `${k}=${escapeProperty(v)}`).join(",");
  return `::error ${p}::${escapeData(message)}`;
}

function clip(s: string): string {
  return s.length > MAX_SNIPPET ? `${s.slice(0, MAX_SNIPPET - 3)}...` : s;
}

/** Collapse to one line and make text safe inside a markdown code span or table cell. */
function mdText(s: string): string {
  return clip(s.replace(/\s+/g, " ").trim())
    .replace(/`/g, "'")
    .replace(/\|/g, "/");
}

/** Annotations for new violations and stale baseline entries. */
export function reportLines(out: CheckOutput): string[] {
  const lines: string[] = [];
  for (const p of out.patterns) {
    for (const v of p.new) {
      const props: [string, string][] = [["file", v.file]];
      if (Number.isInteger(v.line) && v.line > 0)
        props.push(["line", String(v.line)]);
      props.push(["title", p.id]);
      lines.push(
        errorCommand(
          props,
          `New violation of ${p.id} at ${v.file}:${v.line}: ${clip(v.snippet)}`,
        ),
      );
    }
    for (const s of p.stale) {
      lines.push(
        errorCommand(
          [
            ["file", s.file],
            ["title", p.id],
          ],
          `Stale baseline entry for ${p.id} in ${s.file}. The violation is gone; run pattern-check with --update-baseline and commit the baseline.`,
        ),
      );
    }
  }
  return lines;
}

/** One error annotation per load or baseline error. */
export function errorLines(errors: string[]): string[] {
  return errors.map((m) => errorCommand([["title", TITLE]], m));
}

export function totalsLine(out: CheckOutput): string {
  const t = out.totals;
  return `pattern-check: ${out.patternsDeclared} pattern(s), ${t.new} new, ${t.known} known, ${t.stale} stale`;
}

/** Markdown for $GITHUB_STEP_SUMMARY. `out` is null when the check could not run. */
export function summaryMarkdown(
  out: CheckOutput | null,
  errors: string[] = [],
): string {
  if (!out) {
    return [
      "## Pattern check",
      "",
      "Pattern check could not run.",
      "",
      ...errors.map((e) => `- ${mdText(e)}`),
      "",
    ].join("\n");
  }
  const failed = out.totals.new > 0 || out.totals.stale > 0;
  const lines = [
    "## Pattern check",
    "",
    failed
      ? "Pattern check failed: new or stale violations."
      : "Pattern check passed: no new or stale violations.",
    "",
    "| Pattern | New | Known | Stale |",
    "| --- | ---: | ---: | ---: |",
    ...out.patterns.map(
      (p) =>
        `| ${mdText(p.id)} | ${p.new.length} | ${p.known.length} | ${p.stale.length} |`,
    ),
  ];
  const news = out.patterns.flatMap((p) =>
    p.new.map(
      (v) =>
        `- \`${mdText(`${v.file}:${v.line}`)}\` (${mdText(p.id)}): \`${mdText(v.snippet)}\``,
    ),
  );
  if (news.length) lines.push("", "### New violations", "", ...news);
  const stale = out.patterns.flatMap((p) =>
    p.stale.map(
      (s) =>
        `- \`${mdText(s.file)}\` (${mdText(p.id)}): baseline entry no longer matches; run pattern-check with --update-baseline and commit`,
    ),
  );
  if (stale.length) lines.push("", "### Stale baseline entries", "", ...stale);
  lines.push("");
  return lines.join("\n");
}

/** The wrapper never rewrites baselines. */
export function assertReadOnly(o: { update: boolean; init: boolean }): void {
  if (o.update || o.init)
    throw new Error(
      "pattern-check-ci is read-only: --update-baseline and --init-baseline are not allowed",
    );
}

function writeSummary(md: string): void {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (!path) return;
  try {
    appendFileSync(path, `${md}\n`);
  } catch {
    console.log("pattern-check: could not write the step summary");
  }
}

function main(argv: string[]): number {
  let out: CheckOutput | null = null;
  let failed = false;
  const errors: string[] = [];
  try {
    const opts = parseArgs(argv);
    assertReadOnly(opts);
    const r = check(opts);
    out = r.out as unknown as CheckOutput;
    failed = r.failed;
  } catch (e) {
    const list = e instanceof PatternError ? e.errors : [];
    errors.push(
      ...(list.length ? list : [(e as Error).message || "unknown error"]),
    );
  }
  if (out) {
    for (const l of reportLines(out)) console.log(l);
    if (!failed) console.log(totalsLine(out));
  } else {
    for (const l of errorLines(errors)) console.log(l);
  }
  writeSummary(summaryMarkdown(out, errors));
  if (!out) return 2;
  return failed ? 1 : 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
