/**
 * Gitleaks sweep for the leak patrol. When the `gitleaks` binary is on PATH it
 * is run over the transcripts directory in redacted mode and its report is
 * mapped to findings that carry only rule, file, line and session id. The
 * matched text (`Secret`, `Match`, `Fingerprint`, ...) is never copied.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

export interface GitleaksFinding {
  rule: string;
  file: string;
  line: number;
  sessionId: string;
  /** When the transcript line was written; set by filterSince. */
  timestamp?: string | null;
}

/** All matches of one rule; both lists are unique and newest first. */
export interface GitleaksGroup {
  rule: string;
  sessions: string[];
  locations: { file: string; line: number }[];
}

export type RunCmd = (
  cmd: string,
  args: string[],
) => { status: number | null; error?: Error };

const defaultRun: RunCmd = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "ignore" });
  return { status: r.status, error: r.error };
};

export function gitleaksAvailable(run: RunCmd = defaultRun): boolean {
  const r = run("gitleaks", ["version"]);
  return !r.error && r.status === 0;
}

/** Map a gitleaks JSON report to findings. Only whitelisted fields are read. */
export function mapGitleaksReport(report: unknown): GitleaksFinding[] {
  if (!Array.isArray(report)) return [];
  const out: GitleaksFinding[] = [];
  for (const r of report as Record<string, unknown>[]) {
    if (typeof r?.RuleID !== "string" || typeof r?.File !== "string") continue;
    const line = typeof r.StartLine === "number" ? r.StartLine : 0;
    out.push({
      rule: r.RuleID,
      file: r.File,
      line,
      sessionId: basename(r.File).replace(/\.[^.]+$/, ""),
    });
  }
  return out;
}

export function groupByRule(findings: GitleaksFinding[]): GitleaksGroup[] {
  const newestFirst = findings
    .map((f) => {
      const ms = f.timestamp ? Date.parse(f.timestamp) : Number.NaN;
      return { f, ms: Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms };
    })
    .sort(
      (a, b) =>
        // Two untimed entries subtract to NaN, which falls through.
        b.ms - a.ms || a.f.file.localeCompare(b.f.file) || b.f.line - a.f.line,
    );
  const by = new Map<
    string,
    {
      sessions: Set<string>;
      seen: Set<string>;
      locations: GitleaksGroup["locations"];
    }
  >();
  for (const { f } of newestFirst) {
    let g = by.get(f.rule);
    if (!g) {
      g = { sessions: new Set(), seen: new Set(), locations: [] };
      by.set(f.rule, g);
    }
    g.sessions.add(f.sessionId);
    const key = `${f.file}\0${f.line}`;
    if (g.seen.has(key)) continue;
    g.seen.add(key);
    g.locations.push({ file: f.file, line: f.line });
  }
  return [...by.entries()]
    .map(([rule, g]) => ({
      rule,
      sessions: [...g.sessions],
      locations: g.locations,
    }))
    .sort((a, b) => a.rule.localeCompare(b.rule));
}

export interface SweepResult {
  skipped: boolean;
  findings: GitleaksFinding[];
}

/** A transcript line's JSON `timestamp`; nothing else in the line is read. */
function lineTimestamp(line: string): string | null {
  try {
    const ts = (JSON.parse(line) as { timestamp?: unknown } | null)?.timestamp;
    return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts : null;
  } catch {
    return null;
  }
}

/**
 * Timestamp of the line at `index`, else of the next timestamped line: an
 * untimestamped line was written before that one. Null when none follows.
 */
function timestampLookup(lines: string[]): (index: number) => string | null {
  const memo = new Map<number, string | null>();
  return (index) => {
    if (index < 0) return null;
    const walked: number[] = [];
    let found: string | null = null;
    for (let i = index; i < lines.length; i++) {
      const known = memo.get(i);
      if (known !== undefined) {
        found = known;
        break;
      }
      walked.push(i);
      found = lineTimestamp(lines[i] as string);
      if (found !== null) break;
    }
    for (const i of walked) memo.set(i, found);
    return found;
  };
}

/**
 * Stamp each finding with its line's timestamp and drop those not strictly
 * newer than `since`, matching the env-var scanner's per-line window.
 * Findings that get no timestamp are kept.
 */
export function filterSince(
  findings: GitleaksFinding[],
  since: string | undefined,
  readLines: (file: string) => string[] = (f) =>
    readFileSync(f, "utf8").split("\n"),
): GitleaksFinding[] {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const out: GitleaksFinding[] = [];
  // Ordered by file so only one transcript is held in memory at a time.
  let file: string | undefined;
  let timestampAt = timestampLookup([]);
  for (const f of [...findings].sort((a, b) => a.file.localeCompare(b.file))) {
    if (f.file !== file) {
      file = f.file;
      let lines: string[];
      try {
        lines = readLines(f.file);
      } catch {
        lines = [];
      }
      timestampAt = timestampLookup(lines);
    }
    const timestamp = timestampAt(f.line - 1);
    if (timestamp !== null && Date.parse(timestamp) <= sinceMs) continue;
    out.push({ ...f, timestamp });
  }
  return out;
}

/**
 * Run gitleaks over `projectsDir`; keep findings in `onlyFiles` whose line is
 * newer than `since` (the same per-line window as the env-var scan). Returns
 * `skipped: true` when the binary is absent. A gitleaks failure throws with
 * the exit status only.
 */
export function sweepTranscripts(
  projectsDir: string,
  onlyFiles: string[],
  run: RunCmd = defaultRun,
  since?: string,
): SweepResult {
  if (!gitleaksAvailable(run)) return { skipped: true, findings: [] };
  const tmp = mkdtempSync(join(tmpdir(), "leak-gitleaks-"));
  const reportPath = join(tmp, "report.json");
  try {
    const r = run("gitleaks", [
      "dir",
      projectsDir,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--redact",
      "--no-banner",
      "--exit-code",
      "0",
      "--log-level",
      "error",
    ]);
    if (r.error || r.status !== 0)
      throw new Error(`gitleaks failed (exit ${r.status ?? "none"})`);
    const keep = new Set(onlyFiles.map((f) => resolve(f)));
    let report: unknown;
    try {
      report = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      // Never echo the parser message: it can quote report text.
      throw new Error("gitleaks report unreadable");
    }
    const findings = filterSince(
      mapGitleaksReport(report).filter(
        (f) => keep.has(resolve(f.file)),
      ),
      since,
    );
    return { skipped: false, findings };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
