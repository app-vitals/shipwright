/**
 * Exact-match leak scanner core. Self-contained (node builtins only): scans
 * Claude Code JSONL transcripts for known secret values in raw, base64 and
 * URL-encoded form. Findings never contain the secret value or its encodings.
 */
import { createReadStream, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";

export const MIN_SECRET_LENGTH = 8;
export const MIN_DISTINCT_CHARS = 4;

export interface Finding {
  envVar: string;
  sessionId: string;
  file: string;
  line: number;
  timestamp: string | null;
}

export interface ScanOptions {
  /** Skip lines with 1-based number <= afterLine. */
  afterLine?: number;
  /** Skip lines whose timestamp is not strictly after this ISO timestamp. */
  since?: string;
}

export interface ScanLinesOptions extends ScanOptions {
  secrets: Record<string, string>;
  file: string;
}

export interface ScanFilesOptions {
  /** Per-file offsets: lines <= offset are skipped. */
  startLines?: Record<string, number>;
  since?: string;
}

export function isScannableSecret(value: string): boolean {
  if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) return false;
  return new Set(value).size >= MIN_DISTINCT_CHARS;
}

/** All search forms of a value: raw, base64 (padded/unpadded/url-safe), URL-encoded. */
export function buildForms(value: string): string[] {
  const b64 = Buffer.from(value).toString("base64");
  const forms = [
    value,
    b64,
    b64.replace(/=+$/, ""),
    b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    encodeURIComponent(value),
    encodeURI(value),
  ];
  return [...new Set(forms)].filter((f) => f.length > 0);
}

function collectStrings(node: unknown, out: string[]): void {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) collectStrings(n, out);
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
}

function sessionStem(file: string): string {
  return basename(file).replace(/\.[^.]+$/, "");
}

type Prepared = { envVar: string; forms: string[] }[];

function prepare(secrets: Record<string, string>): Prepared {
  return Object.entries(secrets)
    .filter(([, v]) => isScannableSecret(v))
    .map(([envVar, v]) => ({ envVar, forms: buildForms(v) }));
}

function scanOne(text: string, lineNo: number, file: string, prepared: Prepared, since?: string): Finding[] {
  if (!text.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : null;
  if (since && timestamp && !(Date.parse(timestamp) > Date.parse(since))) return [];
  const haystacks = [text];
  if (parsed !== undefined) collectStrings(parsed, haystacks);
  const sessionId = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : sessionStem(file);
  const out: Finding[] = [];
  for (const { envVar, forms } of prepared) {
    if (forms.some((f) => haystacks.some((h) => h.includes(f)))) {
      out.push({ envVar, sessionId, file, line: lineNo, timestamp });
    }
  }
  return out;
}

/** Scan JSONL text (already in memory). Lines are numbered from 1. */
export function scanLines(text: string, opts: ScanLinesOptions): Finding[] {
  const prepared = prepare(opts.secrets);
  if (prepared.length === 0) return [];
  const findings: Finding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (opts.afterLine !== undefined && lineNo <= opts.afterLine) continue;
    findings.push(...scanOne(lines[i] as string, lineNo, opts.file, prepared, opts.since));
  }
  return findings;
}

/** Scan transcript files (streamed line by line) for the given name->value secrets. */
export async function scanTranscripts(
  files: string[],
  secrets: Record<string, string>,
  opts: ScanFilesOptions = {},
): Promise<Finding[]> {
  const prepared = prepare(secrets);
  if (prepared.length === 0) return [];
  const findings: Finding[] = [];
  for (const file of files) {
    const afterLine = opts.startLines?.[file] ?? 0;
    const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Number.POSITIVE_INFINITY });
    let lineNo = 0;
    for await (const text of rl) {
      lineNo++;
      if (lineNo <= afterLine) continue;
      findings.push(...scanOne(text, lineNo, file, prepared, opts.since));
    }
  }
  return findings;
}

/** Recursively list *.jsonl transcript files under a directory (sorted). */
export function listTranscripts(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listTranscripts(p));
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out.sort();
}
