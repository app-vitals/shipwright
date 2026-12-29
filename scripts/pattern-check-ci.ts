#!/usr/bin/env bun
/**
 * scripts/pattern-check-ci.ts
 *
 * CI wrapper around plugins/shipwright/scripts/pattern-check.ts. It runs the
 * same check() and parseArgs() and only changes how the result is reported:
 *
 *   - each new violation becomes a GitHub error annotation with file and line
 *   - each stale baseline entry becomes an error annotation (file, no line)
 *   - each stale pattern exemption becomes an error annotation on
 *     .shipwright/suppressions.yml
 *   - each invalid config field becomes an error annotation on its file
 *   - load, exemption or baseline errors become one error annotation each
 *   - candidate hits are not annotated (they never fail the check); their
 *     count is added to the totals line
 *
 * Violation snippets come from the pull request's code, so every value that
 * reaches the log is escaped as a workflow command argument. Only lines that
 * start with `::` are commands, so escaping `%`, CR and LF keeps any snippet
 * text on the annotation line it belongs to.
 *
 *   bun scripts/pattern-check-ci.ts --repo . --defaults plugins/shipwright/references/patterns
 *
 * Exit codes: 0 no new or stale violations, no stale exemption and no invalid
 * config; 1 otherwise; 2 usage, pattern load, invalid patternExemptions or
 * baseline error.
 */

import {
  check,
  parseArgs,
} from "../plugins/shipwright/scripts/pattern-check.ts";
import { PatternError } from "../plugins/shipwright/scripts/patterns.ts";
import { SuppressionsError } from "../plugins/shipwright/scripts/suppressions.ts";

interface CheckedViolation {
  file: string;
  line: number;
  snippet: string;
}

interface PatternResult {
  id: string;
  new: CheckedViolation[];
  known: CheckedViolation[];
  stale: { file: string; snippet: string }[];
}

/** The subset of pattern-check's JSON output this wrapper reads. */
export interface CheckOutput {
  patternsDeclared: number;
  patterns: PatternResult[];
  totals: {
    new: number;
    known: number;
    stale: number;
    exempted: number;
    candidates?: number;
  };
  /** Hits for the agent to judge; never annotated. */
  candidates?: {
    id: string;
    hits: { file: string; line: number; snippet: string }[];
  }[];
  staleExemptions: { pattern: string; file: string; snippet: string }[];
  configErrors?: { file: string; field: string; message: string }[];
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

/**
 * Annotations for new violations, stale baseline entries, stale exemptions and
 * invalid config fields.
 */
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
  for (const e of out.staleExemptions) {
    lines.push(
      errorCommand(
        [
          ["file", ".shipwright/suppressions.yml"],
          ["title", e.pattern],
        ],
        `Stale pattern exemption for ${e.pattern} in ${e.file}: ${clip(e.snippet)}. It matches no violation; remove the entry from .shipwright/suppressions.yml.`,
      ),
    );
  }
  for (const e of out.configErrors ?? []) {
    lines.push(
      errorCommand(
        [
          ["file", e.file],
          ["title", "config-schema"],
        ],
        `Invalid config in ${e.file}: ${e.field}: ${e.message}`,
      ),
    );
  }
  return lines;
}

/** One error annotation per load or baseline error. */
export function errorLines(errors: string[]): string[] {
  return errors.map((m) => errorCommand([["title", TITLE]], m));
}

export function totalsLine(out: CheckOutput): string {
  const t = out.totals;
  const invalid = out.configErrors?.length;
  const candidates = t.candidates ? `, ${t.candidates} candidate(s)` : "";
  return `pattern-check: ${out.patternsDeclared} pattern(s), ${t.new} new, ${t.known} known, ${t.stale} stale, ${t.exempted} exempted${candidates}${invalid ? `, ${invalid} config error(s)` : ""}`;
}

function main(argv: string[]): number {
  try {
    const r = check(parseArgs(argv));
    const out = r.out as unknown as CheckOutput;
    for (const l of reportLines(out)) console.log(l);
    console.log(totalsLine(out));
    return r.failed ? 1 : 0;
  } catch (e) {
    const errors =
      e instanceof PatternError || e instanceof SuppressionsError
        ? e.errors
        : [(e as Error).message];
    for (const l of errorLines(errors)) console.log(l);
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
