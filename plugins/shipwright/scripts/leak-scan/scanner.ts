/**
 * Exact-match leak scanner core. Self-contained (node builtins only): scans
 * Claude Code JSONL transcripts for known secret values in raw, base64 and
 * URL-encoded form. Findings never contain the secret value or its encodings.
 */
import { createReadStream, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import {
  collectToolNames,
  lineSource,
  type Source,
  type ToolNames,
} from "./lineinfo.ts";

export const MIN_SECRET_LENGTH = 8;
export const MIN_DISTINCT_CHARS = 4;

export interface Finding {
  envVar: string;
  sessionId: string;
  file: string;
  line: number;
  /** The line's own time, else the next timestamped line's, else the previous. */
  timestamp: string | null;
  source: Source;
}

export interface ScanOptions {
  /** Skip lines with 1-based number <= afterLine. */
  afterLine?: number;
  /** Skip lines whose effective timestamp is not strictly after this one. */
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

/**
 * Line-by-line scan of one file. Matches on untimestamped lines wait for the
 * next timestamped line; in a file with none at all they are all kept.
 */
function fileScanner(file: string, prepared: Prepared, since?: string) {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const names: ToolNames = new Map();
  const findings: Finding[] = [];
  let pending: Finding[] = [];
  let previous: string | null = null;

  const emit = (held: Finding[], timestamp: string | null) => {
    if (timestamp !== null && Date.parse(timestamp) <= sinceMs) return;
    for (const f of held) findings.push({ ...f, timestamp });
  };

  return {
    line(text: string, lineNo: number, skip = false): void {
      if (!text.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      collectToolNames(obj, names);
      const own =
        typeof obj.timestamp === "string" && !Number.isNaN(Date.parse(obj.timestamp))
          ? obj.timestamp
          : null;
      if (own !== null) {
        emit(pending, own);
        pending = [];
        previous = own;
      }
      if (skip || (own !== null && Date.parse(own) <= sinceMs)) return;
      const haystacks = [text];
      if (parsed !== undefined) collectStrings(parsed, haystacks);
      const sessionId = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : sessionStem(file);
      for (const { envVar, forms } of prepared) {
        const has = (strings: string[]) => forms.some((f) => strings.some((h) => h.includes(f)));
        if (!has(haystacks)) continue;
        const source = lineSource(
          parsed,
          (block) => {
            const strings: string[] = [];
            collectStrings(block, strings);
            return has(strings);
          },
          names,
        );
        const found: Finding = { envVar, sessionId, file, line: lineNo, timestamp: own, source };
        if (own !== null) findings.push(found);
        else pending.push(found);
      }
    },
    end(): Finding[] {
      emit(pending, previous);
      pending = [];
      // Held matches are emitted late, so restore line order.
      return findings.sort((a, b) => a.line - b.line);
    },
  };
}

/** Scan JSONL text (already in memory). Lines are numbered from 1. */
export function scanLines(text: string, opts: ScanLinesOptions): Finding[] {
  const prepared = prepare(opts.secrets);
  if (prepared.length === 0) return [];
  const scan = fileScanner(opts.file, prepared, opts.since);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    scan.line(lines[i] as string, lineNo, opts.afterLine !== undefined && lineNo <= opts.afterLine);
  }
  return scan.end();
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
    const scan = fileScanner(file, prepared, opts.since);
    let lineNo = 0;
    for await (const text of rl) {
      lineNo++;
      scan.line(text, lineNo, lineNo <= afterLine);
    }
    for (const f of scan.end()) findings.push(f);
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
