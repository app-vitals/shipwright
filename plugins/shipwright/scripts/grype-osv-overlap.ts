#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/grype-osv-overlap.ts
 *
 * Skips JavaScript (npm/Bun) dependencies in the security patrol's grype
 * directory scan when an osv-scanner report covers them, so one lockfile CVE
 * does not become two tasks. Open `grype-cve` entries that osv does not cover
 * and that grype still reports are "held": they must not be resolved just
 * because their matches were skipped.
 *
 * Without a readable osv report nothing is dropped or held.
 *
 * Self-contained so it runs from the plugin cache install location.
 *
 * CLI: grype-osv-overlap.ts <grype-report.json> <osv-report.json> <prior.json> <out.json>
 *   writes the filtered grype report to <out.json> and prints
 *   {dropped, held}. <osv-report.json> may be missing; <prior.json> is the
 *   output of `cron-run-recorder.ts prior`.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

export interface GrypeMatch {
  vulnerability: { id: string };
  relatedVulnerabilities?: { id: string }[];
  artifact: { name: string; version: string; type?: string; purl?: string };
}

export interface GrypeReport {
  matches: GrypeMatch[];
  [key: string]: unknown;
}

export interface Entry {
  file: string;
  line: number;
  description: string;
}

export interface PriorRecord {
  fingerprint: string;
  status: string;
  detail?: { rule?: string; findings?: Entry[] } | null;
}

export interface Prior {
  findings: PriorRecord[];
  imported?: { findings: PriorRecord[] } | null;
}

export interface Held {
  fingerprint: string;
  entries: Entry[];
}

export interface Overlap {
  report: GrypeReport;
  dropped: number;
  held: Held[];
}

interface OsvReport {
  results: {
    packages?: {
      package?: { name?: string; version?: string; ecosystem?: string };
    }[];
  }[];
}

// ─── Core ─────────────────────────────────────────────────────────────────────

/** `<CVE> (<alias>, ...) <package>@<version>`, then a free-form fix note. */
const DESCRIPTION = /^(\S+)(?: \(([^)]*)\))? (\S+)@[^@\s]+(?: \(.*)?$/;

const isJavaScript = ({ artifact }: GrypeMatch): boolean =>
  artifact.type === "npm" || (artifact.purl ?? "").startsWith("pkg:npm/");

const isReadable = (osv: unknown): osv is OsvReport =>
  Array.isArray((osv as OsvReport | null | undefined)?.results);

const packageKey = (name: string, version: string): string =>
  `${name}@${version}`;

/** True when grype still reports the entry as a skipped match osv lacks. */
function isHeld(
  entry: Entry,
  skipped: GrypeMatch[],
  covered: ReadonlySet<string>,
): boolean {
  const parsed = DESCRIPTION.exec(entry.description);
  // Conservative: an entry that cannot be read is never treated as gone.
  if (!parsed) return true;
  const [, cve, aliases, name] = parsed;
  const ids = new Set(
    [cve, ...(aliases?.split(",") ?? [])].map((id) => id.trim().toUpperCase()),
  );
  return skipped.some(
    (m) =>
      m.artifact.name === name &&
      !covered.has(packageKey(name, m.artifact.version)) &&
      [m.vulnerability, ...(m.relatedVulnerabilities ?? [])].some((v) =>
        ids.has(v.id.toUpperCase()),
      ),
  );
}

export function filterGrypeByOsv(
  report: GrypeReport,
  osv: unknown,
  prior: Prior,
): Overlap {
  if (!isReadable(osv)) return { report, dropped: 0, held: [] };

  const skipped = report.matches.filter(isJavaScript);
  const covered = new Set<string>();
  for (const result of osv.results) {
    for (const { package: p } of result.packages ?? []) {
      if (p?.ecosystem === "npm" && p.name && p.version) {
        covered.add(packageKey(p.name, p.version));
      }
    }
  }

  const held: Held[] = [];
  for (const record of [
    ...prior.findings,
    ...(prior.imported?.findings ?? []),
  ]) {
    if (record.status !== "open" || record.detail?.rule !== "grype-cve") {
      continue;
    }
    const entries = (record.detail.findings ?? []).filter((e) =>
      isHeld(e, skipped, covered),
    );
    if (entries.length > 0) {
      held.push({ fingerprint: record.fingerprint, entries });
    }
  }

  return {
    report: {
      ...report,
      matches: report.matches.filter((m) => !isJavaScript(m)),
    },
    dropped: skipped.length,
    held,
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

/** Parsed JSON, or null when the file is missing or not JSON. */
async function readJsonOrNull(path: string): Promise<unknown> {
  try {
    return await Bun.file(path).json();
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [grypeFile, osvFile, priorFile, outFile] = process.argv.slice(2);
  if (!grypeFile || !osvFile || !priorFile || !outFile) {
    console.error(
      "usage: grype-osv-overlap.ts <grype-report.json> <osv-report.json> <prior.json> <out.json>",
    );
    process.exit(2);
  }
  try {
    const { report, dropped, held } = filterGrypeByOsv(
      (await Bun.file(grypeFile).json()) as GrypeReport,
      await readJsonOrNull(osvFile),
      (await Bun.file(priorFile).json()) as Prior,
    );
    await Bun.write(outFile, JSON.stringify(report));
    console.log(JSON.stringify({ dropped, held }));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
