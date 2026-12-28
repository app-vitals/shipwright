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
}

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
  const by = new Map<string, GitleaksGroup>();
  for (const f of findings) {
    const g = by.get(f.rule) ?? { rule: f.rule, sessions: [], locations: [] };
    if (!g.sessions.includes(f.sessionId)) g.sessions.push(f.sessionId);
    g.locations.push({ file: f.file, line: f.line });
    by.set(f.rule, g);
  }
  return [...by.values()]
    .map((g) => ({ ...g, sessions: g.sessions.sort() }))
    .sort((a, b) => a.rule.localeCompare(b.rule));
}

export interface SweepResult {
  skipped: boolean;
  findings: GitleaksFinding[];
}

/**
 * Drop findings whose transcript line is not strictly newer than `since`,
 * matching the env-var scanner's per-line window. The line's JSON `timestamp`
 * is read and nothing else; lines without a parsable timestamp are kept.
 */
export function filterSince(
  findings: GitleaksFinding[],
  since: string | undefined,
  readLines: (file: string) => string[] = (f) =>
    readFileSync(f, "utf8").split("\n"),
): GitleaksFinding[] {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  if (Number.isNaN(sinceMs)) return findings;
  const cache = new Map<string, string[]>();
  return findings.filter((f) => {
    let lines = cache.get(f.file);
    if (!lines) {
      try {
        lines = readLines(f.file);
      } catch {
        lines = [];
      }
      cache.set(f.file, lines);
    }
    let ts: unknown;
    try {
      ts = (JSON.parse(lines[f.line - 1] ?? "") as { timestamp?: unknown })
        ?.timestamp;
    } catch {
      return true;
    }
    if (typeof ts !== "string" || Number.isNaN(Date.parse(ts))) return true;
    return Date.parse(ts) > sinceMs;
  });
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
