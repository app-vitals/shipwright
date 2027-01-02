/**
 * Key sweep for the leak patrol: Betterleaks v2, or gitleaks where no such
 * Betterleaks is on PATH. The scanner runs over a temporary folder of links to
 * the selected transcripts and its report is read from stdout, so the report is
 * never written to disk. The matched value is kept in memory only, to classify
 * and group matches; the text around it and the rest of the report are never
 * copied. Errors never carry output or parser messages. Betterleaks must never
 * validate: that sends the found keys to their providers.
 */
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { kindLabel, maskValue, normalizeValue } from "./classify.ts";
import {
  type Commands,
  collectCommands,
  type KeyFacts,
  type Seen,
  sight,
} from "./facts.ts";
import {
  collectToolNames,
  lineSource,
  type Source,
  type ToolNames,
} from "./lineinfo.ts";
import { collectStrings } from "./scanner.ts";

export interface GitleaksFinding {
  rule: string;
  file: string;
  line: number;
  sessionId: string;
  /** When the transcript line was written; set by filterSince. */
  timestamp?: string | null;
  /** The matched text. In memory only: never log, store or send it. */
  value?: string;
  /** `type` of the transcript line; set by filterSince. */
  lineType?: string;
  /**
   * The text after each place the value stands in its line, none when it is not
   * there as written; set by filterSince. In memory only, like `value`.
   */
  followers?: string[];
  source?: Source;
  /** What the line shows of the key; set by filterSince. In memory only. */
  seen?: Seen;
}

/** The facts of one key, from its value and what its matched lines show. */
export type FactsOf = (value: string, seen: (Seen | undefined)[]) => KeyFacts;

/** One distinct value of a rule, described without the value. */
export interface LeakKey {
  kind: string;
  source: string;
  /**
   * Neither is set when no characters can be shown safely, except that a
   * private key match keeps its fingerprint (see maskValue).
   */
  last4?: string;
  fingerprint?: string;
  /** Distinct file:line places. */
  count: number;
  /** The newest place, as file:line. */
  example: string;
  /** Absent on tasks filed before facts were recorded. */
  facts?: KeyFacts;
}

/** All matches of one rule; every list is unique and newest first. */
export interface GitleaksGroup {
  rule: string;
  sessions: string[];
  locations: { file: string; line: number }[];
  keys: LeakKey[];
}

export type RunCmd = (
  cmd: string,
  args: string[],
) => { status: number | null; error?: Error; stdout?: string };

const MAX_BUFFER = 512 * 1024 * 1024;

/** BETTERLEAKS_* settings could hide findings or turn validation on. */
function scannerEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("BETTERLEAKS_")),
  );
}

export const defaultRun: RunCmd = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    env: scannerEnv(),
  });
  return { status: r.status, error: r.error, stdout: r.stdout ?? "" };
};

export interface Tool {
  name: string;
  minVersion: readonly [number, number, number];
  /** Set when other major versions have another command line or report. */
  sameMajor?: boolean;
  /** Arguments to scan `dir`, following links, with the report on stdout. */
  args: (dir: string) => string[];
  /** Undefined when the report is not a complete one of a known form. */
  map: (report: unknown) => GitleaksFinding[] | undefined;
}

/** In order of preference. */
export const TOOLS: Tool[] = [
  {
    name: "betterleaks",
    minVersion: [2, 0, 3],
    sameMajor: true,
    args: (dir) => [
      "fs",
      dir,
      "--follow-symlinks",
      "--validate=false",
      "--analyze=false",
      // The only marker gitleaks honors; the default adds `betterleaks:allow`.
      "--allow-signature",
      "gitleaks:allow",
      "--output",
      "-",
      "--silent",
      "--exit-code",
      "0",
      "--log-level",
      "error",
    ],
    map: mapBetterleaksReport,
  },
  {
    name: "gitleaks",
    // Older releases treat `--report-path -` as a file name and write it to disk.
    minVersion: [8, 21, 4],
    args: (dir) => [
      "dir",
      dir,
      "--follow-symlinks",
      "--report-format",
      "json",
      "--report-path",
      "-",
      "--no-banner",
      "--exit-code",
      "0",
      "--log-level",
      "error",
    ],
    map: mapGitleaksReport,
  },
];

/** Why the sweep cannot run with this tool, or undefined when it can. */
export function unusable(tool: Tool, run: RunCmd): string | undefined {
  const { name, minVersion, sameMajor } = tool;
  const r = run(name, ["version"]);
  if (r.error || r.status !== 0) return `${name} not found on PATH`;
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec((r.stdout ?? "").trim());
  const need = minVersion.join(".");
  if (!m) return `${name} version is unreadable (${need} or newer is needed)`;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [a, b, c] = minVersion;
  const version = `${major}.${minor}.${patch}`;
  if (sameMajor && major > a) return `${name} ${version} is not a v${a}`;
  const older = major !== a ? major < a : minor !== b ? minor < b : patch < c;
  return older ? `${name} ${version} is older than ${need}` : undefined;
}

const sessionOf = (file: string) => basename(file).replace(/\.[^.]+$/, "");

/**
 * Map a Betterleaks v2 JSON report to findings. Only whitelisted fields are
 * read. Undefined for a cut-off scan or another schema.
 */
export function mapBetterleaksReport(
  report: unknown,
): GitleaksFinding[] | undefined {
  const r = report as {
    schema_version?: unknown;
    findings?: unknown;
    scan?: { state?: unknown };
  } | null;
  if (
    r?.schema_version !== "1" ||
    r.scan?.state !== "complete" ||
    !Array.isArray(r.findings)
  )
    return undefined;
  const out: GitleaksFinding[] = [];
  for (const f of r.findings) {
    const file = f?.location?.path;
    if (typeof f?.rule_id !== "string" || typeof file !== "string") continue;
    const line = f.location.start_line;
    const value = f.match?.value;
    out.push({
      rule: f.rule_id,
      file,
      line: typeof line === "number" ? line : 0,
      sessionId: sessionOf(file),
      ...(typeof value === "string" && value ? { value } : {}),
    });
  }
  return out;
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
      sessionId: sessionOf(r.File),
      ...(typeof r.Secret === "string" && r.Secret ? { value: r.Secret } : {}),
    });
  }
  return out;
}

type KeyEntry = {
  key: LeakKey;
  places: Set<string>;
  /** In memory only, for the facts. */
  value: string;
  seen: (Seen | undefined)[];
};

/** `keys` is indexed by the normalized value and dies with groupByRule. */
function addKey(
  keys: Map<string, KeyEntry>,
  f: GitleaksFinding,
  value: string,
  place: string,
): void {
  const normalized = normalizeValue(value);
  let entry = keys.get(normalized);
  if (!entry) {
    entry = {
      key: {
        kind: kindLabel(f.rule),
        source: f.source ?? "unknown",
        ...maskValue(value),
        count: 0,
        example: `${f.file}:${f.line}`,
      },
      places: new Set(),
      value,
      seen: [],
    };
    keys.set(normalized, entry);
  }
  entry.places.add(place);
  entry.seen.push(f.seen);
}

export function groupByRule(
  findings: GitleaksFinding[],
  factsOf?: FactsOf,
): GitleaksGroup[] {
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
      keys: Map<string, KeyEntry>;
    }
  >();
  for (const { f } of newestFirst) {
    let g = by.get(f.rule);
    if (!g) {
      g = {
        sessions: new Set(),
        seen: new Set(),
        locations: [],
        keys: new Map(),
      };
      by.set(f.rule, g);
    }
    g.sessions.add(f.sessionId);
    const key = `${f.file}\0${f.line}`;
    if (f.value !== undefined) addKey(g.keys, f, f.value, key);
    if (g.seen.has(key)) continue;
    g.seen.add(key);
    g.locations.push({ file: f.file, line: f.line });
  }
  return [...by.entries()]
    .map(([rule, g]) => ({
      rule,
      sessions: [...g.sessions],
      locations: g.locations,
      keys: [...g.keys.values()].map((k) => ({
        ...k.key,
        count: k.places.size,
        ...(factsOf ? { facts: factsOf(k.value, k.seen) } : {}),
      })),
    }))
    .sort((a, b) => a.rule.localeCompare(b.rule));
}

export interface SweepResult {
  /** Why the sweep did not run. */
  skipped?: string;
  findings: GitleaksFinding[];
}

type Line = { type?: unknown; timestamp?: unknown } | null;

function parseLine(line: string | undefined): Line {
  try {
    const obj = JSON.parse(line ?? "") as unknown;
    return obj && typeof obj === "object" ? (obj as Line) : null;
  } catch {
    return null;
  }
}

function lineTimestamp(line: string): string | null {
  const ts = parseLine(line)?.timestamp;
  return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts : null;
}

/**
 * Timestamp of the line at `index`, else of the next timestamped line (an
 * untimestamped line was written before that one), else of the previous one.
 * Null when the file has none.
 */
function timestampLookup(lines: string[]): (index: number) => string | null {
  const memo = new Map<number, string | null>();
  let last: string | null | undefined;
  const lastInFile = () => {
    if (last !== undefined) return last;
    last = null;
    for (let i = lines.length - 1; i >= 0 && last === null; i--)
      last = lineTimestamp(lines[i] as string);
    return last;
  };
  return (index) => {
    if (index < 0) return null;
    const walked: number[] = [];
    let found: string | null | undefined;
    for (let i = index; i < lines.length; i++) {
      found = memo.get(i);
      if (found !== undefined) break;
      walked.push(i);
      found = lineTimestamp(lines[i] as string) ?? undefined;
      if (found !== undefined) break;
    }
    // Nothing follows, so the previous timestamp is the file's last one.
    const result = found ?? lastInFile();
    for (const i of walked) memo.set(i, result);
    return result;
  };
}

/** tool_use id -> name and command over a whole transcript. */
function toolUses(lines: string[]): { names: ToolNames; commands: Commands } {
  const names: ToolNames = new Map();
  const commands: Commands = new Map();
  for (const line of lines)
    if (line.includes('"tool_use"')) {
      const obj = parseLine(line);
      collectToolNames(obj, names);
      collectCommands(obj, commands);
    }
  return { names, commands };
}

/** The value as written in the file, and as the text it stands for. */
function needlesOf(value: string): string[] {
  try {
    const text = JSON.parse(`"${value}"`) as string;
    return text && text !== value ? [value, text] : [value];
  } catch {
    return [value];
  }
}

/** Enough to see whether a value goes on or wraps onto the next lines. */
const FOLLOWER_LENGTH = 2048;

function followersOf(line: string, value: string): string[] {
  const out: string[] = [];
  for (let i = line.indexOf(value); i >= 0; i = line.indexOf(value, i + 1)) {
    const end = i + value.length;
    out.push(line.slice(end, end + FOLLOWER_LENGTH));
  }
  return out;
}

/**
 * Stamp each finding with its line's timestamp, type and source, and drop those
 * not strictly newer than `since`, matching the env-var scanner's window.
 * Findings in a file with no timestamps are kept.
 */
export function filterSince(
  findings: GitleaksFinding[],
  since: string | undefined,
  readLines: (file: string) => string[] = (f) =>
    readFileSync(f, "utf8").split("\n"),
  credentialNames: Set<string> = new Set(),
): GitleaksFinding[] {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const out: GitleaksFinding[] = [];
  // Ordered by file so only one transcript is held in memory at a time.
  let file: string | undefined;
  let lines: string[] = [];
  let names: ToolNames = new Map();
  let commands: Commands = new Map();
  let timestampAt = timestampLookup(lines);
  for (const f of [...findings].sort((a, b) => a.file.localeCompare(b.file))) {
    if (f.file !== file) {
      file = f.file;
      try {
        lines = readLines(f.file);
      } catch {
        lines = [];
      }
      ({ names, commands } = toolUses(lines));
      timestampAt = timestampLookup(lines);
    }
    const timestamp = timestampAt(f.line - 1);
    if (timestamp !== null && Date.parse(timestamp) <= sinceMs) continue;
    const obj = parseLine(lines[f.line - 1]);
    const value = f.value;
    let seen: Seen | undefined;
    if (value) {
      const pairs: [string, string][] = [];
      const texts: string[] = [];
      if (obj)
        collectStrings(obj, texts, (k, v) => {
          pairs.push([k, v]);
        });
      else texts.push(lines[f.line - 1] ?? "");
      seen = sight({
        obj,
        texts,
        pairs,
        needles: needlesOf(value),
        commands,
        toolNames: names,
        names: credentialNames,
      });
    }
    out.push({
      ...f,
      timestamp,
      ...(value
        ? { followers: followersOf(lines[f.line - 1] ?? "", value) }
        : {}),
      ...(typeof obj?.type === "string" ? { lineType: obj.type } : {}),
      source: lineSource(
        obj,
        // The value is as written in the file, so compare in that form.
        (block) => !!value && JSON.stringify(block).includes(value),
        names,
      ),
      ...(seen ? { seen } : {}),
    });
  }
  return out;
}

/** The path with symlinks resolved, or only absolute when it does not exist. */
function realPath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
}

/**
 * Run `tool` over `files` alone, through a private folder holding one link per
 * file, removed afterwards. Links have numbered names, since base names repeat
 * between projects. Without --follow-symlinks neither tool reads a link, and
 * both still exit 0.
 */
function runOverLinks(
  files: Iterable<string>,
  tool: Tool,
  run: RunCmd,
): ReturnType<RunCmd> {
  const dir = mkdtempSync(join(tmpdir(), "leak-sweep-"));
  try {
    let i = 0;
    for (const file of files) symlinkSync(file, join(dir, `${i++}.jsonl`));
    return run(tool.name, tool.args(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run the first usable tool over `files`, the transcripts to read; keep findings
 * whose line is newer than `since` (the same per-line window as the env-var
 * scan). Findings name a file by its real path. A file that cannot be read may
 * be passed over without failing, so the caller checks that first. `skipped`
 * says why no tool is usable. A failed scan throws with the exit status only,
 * and the other tool is not tried.
 */
export function sweepTranscripts(
  files: string[],
  run: RunCmd = defaultRun,
  since?: string,
  credentialNames?: Set<string>,
): SweepResult {
  const reasons: string[] = [];
  const tool = TOOLS.find((t) => {
    const reason = unusable(t, run);
    if (reason) reasons.push(reason);
    return !reason;
  });
  if (!tool) return { skipped: reasons.join("; "), findings: [] };
  const selected = new Set(files.map(realPath));
  const r = runOverLinks(selected, tool, run);
  if (r.error || r.status !== 0)
    throw new Error(`${tool.name} failed (exit ${r.status ?? "none"})`);
  let found: GitleaksFinding[] | undefined;
  try {
    found = tool.map(JSON.parse(r.stdout ?? ""));
  } catch {
    // Never echo the parser message: it can quote report text.
  }
  if (!found) throw new Error(`${tool.name} report unreadable`);
  return {
    findings: filterSince(
      found
        .map((f) => ({ ...f, file: realPath(f.file) }))
        .filter((f) => selected.has(f.file)),
      since,
      undefined,
      credentialNames,
    ),
  };
}
