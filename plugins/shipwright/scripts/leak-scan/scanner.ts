/**
 * Leak scanner core. Self-contained (node builtins only): scans Claude Code
 * JSONL transcripts for known secret values in raw, base64 and URL-encoded
 * form, for cut-off pieces of their raw form, and for random-looking values
 * assigned to known credential names. Findings never contain a value, a piece
 * of one or an encoding of it, except that `seen.hosts` is line text: it stays
 * in memory until destinationOf (facts.ts) has checked it.
 */
import {
  closeSync,
  createReadStream,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { classify, maskValue, pieceSource } from "./classify.ts";
import {
  type Commands,
  collectCommands,
  type Seen,
  type Shape,
  shapeOf,
  sight,
} from "./facts.ts";
import {
  collectToolNames,
  lineSource,
  type Source,
  type ToolNames,
} from "./lineinfo.ts";

export const MIN_SECRET_LENGTH = 8;
export const MIN_DISTINCT_CHARS = 4;
/** A piece is reported at half its value, and never below this. */
const MIN_PIECE_LENGTH = 16;
/** Shortest value taken as a key on the strength of the name beside it. */
const MIN_NAMED_LENGTH = 20;
const MIN_NAMED_DISTINCT = 10;
/** Length of the substrings a piece is first looked for by. */
const SEED_LENGTH = 8;

export interface Finding {
  envVar: string;
  sessionId: string;
  file: string;
  line: number;
  /** The line's own time, else the next timestamped line's, else the previous. */
  timestamp: string | null;
  source: Source;
  /** Set when only a piece was found: characters the piece is short of. */
  missing?: number;
  /** Set when a value that is not the current one stands next to the name. */
  byName?: true;
  /** Of the piece or named value, never the complete one; see maskValue. */
  last4?: string;
  fingerprint?: string;
  /** Of a named value only; the current value's is known to the caller. */
  shape?: Shape;
  /** What the line shows of the key. */
  seen?: Seen;
}

export interface ScanOptions {
  /** Skip lines with 1-based number <= afterLine. */
  afterLine?: number;
  /** Skip lines whose effective timestamp is not strictly after this one. */
  since?: string;
  /** Credential names whose assigned values are looked for. */
  names?: string[];
  /** Each value found next to a name, for the caller to hold in memory only. */
  onNameValue?: (value: string) => void;
}

export interface ScanLinesOptions extends ScanOptions {
  secrets: Record<string, string>;
  file: string;
}

export interface ScanFilesOptions extends Omit<ScanOptions, "afterLine"> {
  /** Per-file offsets: lines <= offset are skipped. */
  startLines?: Record<string, number>;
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

/** `pair` sees every object entry that holds a string. */
export function collectStrings(
  node: unknown,
  out: string[],
  pair?: (key: string, value: string) => void,
): void {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) collectStrings(n, out, pair);
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      out.push(k);
      if (typeof v === "string") pair?.(k, v);
      collectStrings(v, out, pair);
    }
  }
}

function sessionStem(file: string): string {
  return basename(file).replace(/\.[^.]+$/, "");
}

/** Shortest piece of a value of `length` characters that is reported. */
function minPieceLength(length: number): number {
  return Math.max(MIN_PIECE_LENGTH, Math.ceil(length / 2));
}

type FindPiece = (text: string) => string | undefined;

/**
 * Finds the longest reportable piece of `value` in a text. Any piece of the
 * minimum length holds one of a few fixed seeds, so only those are searched
 * for and each hit is extended both ways.
 */
export function pieceFinder(value: string): FindPiece {
  const min = minPieceLength(value.length);
  const seeds: { at: number; text: string }[] = [];
  for (let at = 0; at + SEED_LENGTH <= value.length; at += min - SEED_LENGTH + 1)
    seeds.push({ at, text: value.slice(at, at + SEED_LENGTH) });
  return (text) => {
    if (text.length < min || value.length < min) return undefined;
    let best: string | undefined;
    for (const seed of seeds) {
      for (let hit = text.indexOf(seed.text); hit >= 0; hit = text.indexOf(seed.text, hit + 1)) {
        let from = seed.at;
        let start = hit;
        while (from > 0 && start > 0 && value[from - 1] === text[start - 1]) {
          from--;
          start--;
        }
        let to = seed.at + SEED_LENGTH;
        let end = hit + SEED_LENGTH;
        while (to < value.length && end < text.length && value[to] === text[end]) {
          to++;
          end++;
        }
        if (to - from >= min && to - from > (best?.length ?? 0))
          best = value.slice(from, to);
      }
    }
    return best;
  };
}

/** Characters of an unquoted key; anything else ends it. */
const NAMED_CHARS = "[\\w.+/~!$*^=\u2022\u2026-]+";
const NAMED_VALUE = new RegExp(`^${NAMED_CHARS}$`);
const PATH_START = /^(\.{0,2}|~)\//;
/** A word, number or version, as identifiers and slugs are made of. */
const WORD = /^([A-Za-z]*\d{0,4}|v\d+)$/;

/** Whether a value beside a credential name looks like a real key. */
function looksRandom(value: string): boolean {
  return (
    value.length >= MIN_NAMED_LENGTH &&
    NAMED_VALUE.test(value) &&
    /[A-Za-z]/.test(value) &&
    /\d/.test(value) &&
    new Set(value).size >= MIN_NAMED_DISTINCT &&
    !value.startsWith("$") &&
    !value.startsWith("=") &&
    !PATH_START.test(value) &&
    !value.startsWith("process.env.") &&
    !value.split(/[-_./+=]+/).every((part) => WORD.test(part)) &&
    classify(value) === null
  );
}

/** What output puts where it cut or masked a value. */
const CUT_MARK = /\.{3,}|\*{3,}|\u2022{3,}|\u2026+/;
const CUT_END = new RegExp(`(?:${CUT_MARK.source})$`);

/**
 * `NAME=value` and `"NAME": "value"`, with any depth of escaped quotes. A name
 * may follow an escaped line break or tab, whose letter is not part of it.
 */
function assignmentPattern(names: string[]): RegExp {
  const any = names
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return new RegExp(
    `(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]))(${any})(?:=|\\\\*["']\\s*:\\s*(?=\\\\*["']))\\\\*["']?(${NAMED_CHARS})(?=$|[\\s"'\\\\,;)\\]}<>|&\`])`,
    "g",
  );
}

type Prepared = {
  secrets: {
    envVar: string;
    value: string;
    forms: string[];
    /** Finds a piece of the secret part; unset when that cannot be isolated. */
    piece?: FindPiece;
    /** Finds a piece of any part of the value. */
    anyPiece: FindPiece;
  }[];
  names: Set<string>;
  assignment?: RegExp;
  onNameValue?: (value: string) => void;
};

function prepare(
  secrets: Record<string, string>,
  { names = [], onNameValue }: ScanOptions,
): Prepared {
  return {
    secrets: Object.entries(secrets)
      .filter(([, v]) => isScannableSecret(v))
      .map(([envVar, value]) => {
        const source = pieceSource(value);
        return {
          envVar,
          value,
          forms: buildForms(value),
          piece: source === undefined ? undefined : pieceFinder(source),
          anyPiece: pieceFinder(value),
        };
      }),
    names: new Set(names),
    assignment: names.length > 0 ? assignmentPattern(names) : undefined,
    onNameValue,
  };
}

const isEmpty = (p: Prepared) => p.secrets.length === 0 && p.names.size === 0;

/**
 * Random-looking values assigned to a known name in one line, per name. The
 * current value and anything holding a piece of it are left to the value match.
 */
function namedValues(
  { names, assignment, secrets }: Prepared,
  strings: string[],
  pairs: [string, string][],
): [string, string][] {
  if (!assignment) return [];
  const assigned = [...pairs];
  for (const text of strings) {
    // A cheap test first: most text names no credential.
    let named = false;
    for (const name of names)
      if (text.includes(name)) {
        named = true;
        break;
      }
    if (!named) continue;
    for (const m of text.matchAll(assignment)) assigned.push([m[1] as string, m[2] as string]);
  }
  const out = new Map<string, [string, string]>();
  for (const [name, raw] of assigned) {
    // A sentence's full stop is not part of the key.
    const shown = raw.replace(/(?<!\.)\.$/, "");
    const value = shown.replace(CUT_END, "");
    // With its mark too: a masked value may look random without it.
    if (!looksRandom(shown) || !looksRandom(value)) continue;
    const parts = value.split(CUT_MARK);
    const current = secrets.some(
      (s) =>
        s.value.includes(value) ||
        parts.every((part) => s.value.includes(part)) ||
        s.forms.some((f) => value.includes(f)) ||
        s.anyPiece(value) !== undefined,
    );
    if (!current) out.set(`${name}\0${value}`, [name, value]);
  }
  return [...out.values()];
}

/**
 * Line-by-line scan of one file. Matches on untimestamped lines wait for the
 * next timestamped line; in a file with none at all they are all kept.
 */
function fileScanner(file: string, prepared: Prepared, since?: string) {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const names: ToolNames = new Map();
  const commands: Commands = new Map();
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
      collectCommands(obj, commands);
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
      const pairs: [string, string][] = [];
      /** Every entry, for the header names beside a match. */
      const entries: [string, string][] = [];
      if (parsed !== undefined)
        collectStrings(parsed, haystacks, (k, v) => {
          entries.push([k, v]);
          if (prepared.names.has(k)) pairs.push([k, v]);
        });
      const sessionId = typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : sessionStem(file);
      const add = (
        envVar: string,
        holds: (strings: string[]) => boolean,
        /** The value as the line holds it. */
        needles: string[],
        extra: Partial<Finding> = {},
      ) => {
        const source = lineSource(
          parsed,
          (block) => {
            const strings: string[] = [];
            collectStrings(block, strings);
            return holds(strings);
          },
          names,
        );
        const seen = sight({
          obj: parsed,
          texts: parsed === undefined ? haystacks : haystacks.slice(1),
          pairs: entries,
          needles,
          commands,
          toolNames: names,
          names: prepared.names,
        });
        const found: Finding = { envVar, sessionId, file, line: lineNo, timestamp: own, source, ...extra, ...(seen ? { seen } : {}) };
        if (own !== null) findings.push(found);
        else pending.push(found);
      };
      const has = (forms: string[], strings: string[]) =>
        forms.some((f) => strings.some((h) => h.includes(f)));
      const complete = prepared.secrets.filter((s) => has(s.forms, haystacks));
      for (const { envVar, forms } of complete) add(envVar, (strings) => has(forms, strings), forms);
      // The raw line only repeats the parsed strings, still escaped, so pieces
      // and names are looked for in those alone.
      const texts = parsed === undefined ? haystacks : haystacks.slice(1);
      for (const secret of prepared.secrets) {
        if (!secret.piece || complete.includes(secret)) continue;
        let piece = "";
        for (const h of texts) {
          const found = secret.piece(h);
          if (found && found.length > piece.length) piece = found;
        }
        // Text shared with a value that is here in full belongs to that one.
        if (!piece || complete.some((s) => s.value.includes(piece))) continue;
        add(secret.envVar, (strings) => strings.some((h) => h.includes(piece)), [piece], {
          missing: secret.value.length - piece.length,
          // Safe to show: pieceSource gives nothing for a value that is not.
          ...maskValue(piece),
        });
      }
      for (const [envVar, value] of namedValues(prepared, texts, pairs)) {
        const mask = maskValue(value);
        // Without a fingerprint a judged value could not be told from a new one.
        if (!mask.fingerprint) continue;
        prepared.onNameValue?.(value);
        add(envVar, (strings) => strings.some((h) => h.includes(value)), [value], { byName: true, shape: shapeOf(value), ...mask });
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
  const prepared = prepare(opts.secrets, opts);
  if (isEmpty(prepared)) return [];
  const scan = fileScanner(opts.file, prepared, opts.since);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    scan.line(lines[i] as string, lineNo, opts.afterLine !== undefined && lineNo <= opts.afterLine);
  }
  return scan.end();
}

/**
 * A descriptor of a transcript that can be read, or undefined when the file no
 * longer exists. Any other failure throws: a run must not complete with a
 * transcript unread.
 */
function openTranscript(file: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    // At position 0, so the descriptor still reads from the start.
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return fd;
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return undefined;
    throw new Error(`cannot read transcript ${file} (${code ?? "unknown"})`);
  }
}

/** The files that still exist; throws on one that cannot be read. */
export function readableTranscripts(files: string[]): string[] {
  return files.filter((file) => {
    const fd = openTranscript(file);
    if (fd !== undefined) closeSync(fd);
    return fd !== undefined;
  });
}

/** Scan transcript files (streamed line by line) for name->value secrets and `opts.names`. */
export async function scanTranscripts(
  files: string[],
  secrets: Record<string, string>,
  opts: ScanFilesOptions = {},
): Promise<Finding[]> {
  const prepared = prepare(secrets, opts);
  if (isEmpty(prepared)) return [];
  const findings: Finding[] = [];
  for (const file of files) {
    const afterLine = opts.startLines?.[file] ?? 0;
    const fd = openTranscript(file);
    if (fd === undefined) continue;
    const rl = createInterface({ input: createReadStream(file, { fd, encoding: "utf8" }), crlfDelay: Number.POSITIVE_INFINITY });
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
