/**
 * scripts/semgrep-gate.ts
 *
 * Decide the Semgrep PR gate from a `semgrep scan --baseline-commit` JSON
 * report, which holds only the findings the PR adds. High-severity findings
 * fail; the rest are printed. Semgrep's own `--severity ERROR` is not used
 * because it also drops rules rated HIGH or CRITICAL.
 *
 * CLI: `bun scripts/semgrep-gate.ts <report.json>`. Exit 0 pass, 1 blocking
 * findings, 2 unreadable report.
 */
import { readFileSync } from "node:fs";

const BLOCKING = new Set(["ERROR", "HIGH", "CRITICAL"]);

interface Finding {
  check_id: string;
  path: string;
  start: { line: number };
  extra: { severity: string };
}

export interface GateResult {
  exitCode: 0 | 1 | 2;
  lines: string[];
}

const scannerError: GateResult = {
  exitCode: 2,
  lines: ["::error::Semgrep report is missing or malformed (scanner error)."],
};

// GitHub workflow-command escaping.
const escapeData = (s: string): string =>
  s.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeProperty = (s: string): string =>
  escapeData(s).replaceAll(":", "%3A").replaceAll(",", "%2C");

export function evaluateReport(text: string): GateResult {
  let results: Finding[];
  try {
    results = JSON.parse(text).results;
  } catch {
    return scannerError;
  }
  if (!Array.isArray(results)) return scannerError;

  let blocking = 0;
  const lines = results.map((f) => {
    const where = `${f.path}:${f.start.line}`;
    if (!BLOCKING.has(f.extra.severity))
      return escapeData(`${f.extra.severity} ${f.check_id} ${where}`);
    blocking++;
    return `::error file=${escapeProperty(f.path)},line=${f.start.line}::${escapeData(`${f.check_id} (${f.extra.severity})`)}`;
  });
  lines.push(
    `Semgrep gate: ${results.length} finding(s) added by this PR, ${blocking} high severity.`,
  );
  return { exitCode: blocking > 0 ? 1 : 0, lines };
}

function main(path: string | undefined): number {
  let text = "";
  try {
    text = readFileSync(path ?? "", "utf8");
  } catch {
    // An unreadable report is reported as a scanner error below.
  }
  const { exitCode, lines } = evaluateReport(text);
  for (const line of lines) console.log(line);
  return exitCode;
}

if (import.meta.main) process.exit(main(process.argv[2]));
