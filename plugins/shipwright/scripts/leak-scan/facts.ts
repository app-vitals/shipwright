/**
 * The facts a leak task states about one key, and the verdict they give. Every
 * fact is picked from a fixed list, is a name the scan already knows, or is a
 * number. A host name is the only text taken from a transcript line, and
 * destinationOf decides what of it may be stored.
 */
import {
  isBrokerPlaceholder,
  normalizeValue,
  pieceSource,
} from "./classify.ts";

const PROGRAMS = [
  "curl",
  "wget",
  "git",
  "gh",
  "kubectl",
  "docker",
  "psql",
  "env or printenv",
  "file read",
  "other",
] as const;
type Program = (typeof PROGRAMS)[number];

const HEADERS = [
  "Authorization",
  "Proxy-Authorization",
  "X-API-Key",
  "X-Auth-Token",
  "PRIVATE-TOKEN",
  "api-key",
  "apikey",
  "Cookie",
];

const THIS_MACHINE = "this machine";
const IN_CLUSTER = "inside the cluster";
const PUBLIC_HOST = "public host";
const NONE_SEEN = "none seen";
const CATEGORIES = [THIS_MACHINE, IN_CLUSTER, PUBLIC_HOST, NONE_SEEN];

const LOOKS = ["plain words", "random-looking"] as const;
const IN_USE = ["yes", "no", "not known"] as const;
export type InUse = (typeof IN_USE)[number];

/** Most programs, names or destinations one key lists. */
const MAX_LISTED = 3;
const MAX_HOST_LENGTH = 80;
/** A partial key short of this many characters or fewer can be guessed. */
export const GUESSABLE_CHARS = 4;

export interface Shape {
  length: number;
  /** Unset when the value is neither. */
  look?: (typeof LOOKS)[number];
}

export interface KeyFacts {
  programs: Program[];
  names: string[];
  destinations: string[];
  length?: number;
  look?: Shape["look"];
  /** Characters a cut-off piece is short of the value. */
  missing?: number;
  inUse: InUse;
}

/** What one match shows. In memory only: `hosts` is transcript text. */
export interface Seen {
  program?: Program;
  names?: string[];
  hosts?: string[];
}

// ─── Reading one line ────────────────────────────────────────────────────────

/** tool_use id -> command, gathered from earlier lines of one transcript. */
export type Commands = Map<string, string>;

const MAX_COMMAND_LENGTH = 20_000;

type Block = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
  input?: { command?: unknown };
};

function blocksOf(obj: unknown): Block[] {
  const content = (obj as { message?: { content?: unknown } } | null)?.message
    ?.content;
  return Array.isArray(content)
    ? content.filter((b): b is Block => !!b && typeof b === "object")
    : [];
}

export function collectCommands(obj: unknown, commands: Commands): void {
  for (const b of blocksOf(obj))
    if (
      b.type === "tool_use" &&
      b.name === "Bash" &&
      typeof b.id === "string" &&
      typeof b.input?.command === "string"
    )
      commands.set(b.id, b.input.command.slice(0, MAX_COMMAND_LENGTH));
}

/** The simple commands of a command line, quoted separators left alone. */
function segments(command: string): string[] {
  const text = command.replace(/\\\r?\n/g, " ");
  const out: string[] = [];
  let quote = "";
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\\" && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    // `&` inside a word belongs to a URL.
    else if (
      "|;\n".includes(c) ||
      (c === "&" && (text[i + 1] === "&" || /\s/.test(text[i - 1] ?? " "))) ||
      (c === "$" && text[i + 1] === "(")
    ) {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out.filter((s) => s.replace(/[&(\s]/g, ""));
}

const WRAPPERS = new Set(["sudo", "nohup", "time", "exec", "then", "do"]);
const NO_PROGRAM = new Set(["export", "local", "declare", "set", "cd"]);
const READERS = new Set(["cat", "head", "tail", "less", "more"]);
/** These take a pattern or script first, so a file is their second word. */
const FILTERS = new Set(["grep", "rg", "sed", "awk"]);
const NAMED_PROGRAMS = new Set(["curl", "wget", "git", "gh", "kubectl"])
  .add("docker")
  .add("psql");

/** Undefined when a segment only assigns, changes directory or filters. */
function programOf(words: string[]): Program | undefined {
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (w === "timeout") i++;
    else if (!/^[A-Za-z_]\w*=/.test(w) && !WRAPPERS.has(w)) break;
  }
  const first = words[i]?.replace(/^.*\//, "");
  if (!first || NO_PROGRAM.has(first)) return undefined;
  const args: string[] = [];
  for (let n = i + 1; n < words.length; n++) {
    const w = words[n] as string;
    // A redirection and its target are not operands, nor is a line count.
    if (/^(\d*>>?|<<-?)$/.test(w)) n++;
    else if (!/^(-|<|\d*>|\d+$)/.test(w)) args.push(w);
  }
  if (first === "printenv") return "env or printenv";
  if (first === "env") {
    const rest = args.findIndex((w) => !w.includes("="));
    return rest < 0 ? "env or printenv" : programOf(args.slice(rest));
  }
  if (READERS.has(first)) return args.length > 0 ? "file read" : undefined;
  if (FILTERS.has(first)) {
    const recursive = words.some((w) => /^-[A-Za-z]*r/.test(w));
    return args.length > 1 || recursive ? "file read" : undefined;
  }
  return NAMED_PROGRAMS.has(first) ? (first as Program) : "other";
}

const wordsOf = (segment: string) =>
  segment
    .replace(/^[\s&({]+/, "")
    .split(/\s+/)
    .filter(Boolean);

const holds = (text: string, needles: string[]) =>
  needles.some((n) => text.includes(n));

/** Of the segment holding the value, else the first named one. */
function commandProgram(
  command: string,
  needles: string[],
): Program | undefined {
  const parts = segments(command);
  const holding = parts.find((p) => holds(p, needles));
  const own = holding === undefined ? undefined : programOf(wordsOf(holding));
  if (own) return own;
  return parts
    .map((p) => programOf(wordsOf(p)))
    .find((p) => p !== undefined && p !== "other");
}

const URL_AUTHORITY =
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/([^\s/?#"'`<>\\|;,)]+)|(?<![\w.-])git@([a-z0-9.-]+):|(?<![\w./@-])((?:localhost|127\.0\.0\.1):\d+)/gi;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9-]+)*$|^::1$/;

/** The host of an authority, without user info or port; undefined if unclear. */
function hostOf(authority: string): string | undefined {
  const rest = authority.slice(authority.lastIndexOf("@") + 1).toLowerCase();
  const bracketed = /^\[([0-9a-f:]+)\](?::\d{1,5})?$/.exec(rest);
  if (bracketed) return bracketed[1];
  const host = rest.replace(/:\d{1,5}$/, "").replace(/\.$/, "");
  // Longer than any real name, and slow to check.
  return host.length <= 500 && HOST.test(host) ? host : undefined;
}

function hostsIn(text: string): string[] {
  return [...text.matchAll(URL_AUTHORITY)]
    .map((m) => hostOf((m[1] ?? m[2] ?? m[3]) as string))
    .filter((h): h is string => h !== undefined);
}

const ASSIGNED_TO =
  /([A-Za-z_][A-Za-z0-9_-]*)\\*["']?\s*[:=]\s*\\*["']?(?:(?:bearer|basic|token|apikey)\s+)?\\*["']?$/i;

/** The listed spelling of a name, never the line's own. */
function knownName(found: string, names: Set<string>): string | undefined {
  if (names.has(found)) return found;
  const lower = found.toLowerCase();
  return HEADERS.find((h) => h.toLowerCase() === lower);
}

/** Most places of one value looked at in one string. */
const MAX_OCCURRENCES = 20;

function namesBefore(
  text: string,
  needle: string,
  names: Set<string>,
  out: Set<string>,
): void {
  let at = text.indexOf(needle);
  for (let n = 0; at >= 0 && n < MAX_OCCURRENCES; n++) {
    const found = ASSIGNED_TO.exec(text.slice(Math.max(0, at - 120), at))?.[1];
    const name = found && knownName(found, names);
    if (name) out.add(name);
    at = text.indexOf(needle, at + 1);
  }
}

interface LineView {
  /** The parsed transcript line. */
  obj: unknown;
  /** Its strings, or the line itself when it is not JSON. */
  texts: string[];
  /** Object entries whose key is a known credential name. */
  pairs?: [string, string][];
  /** The forms of the matched value as the line holds it. */
  needles: string[];
  commands: Commands;
  toolNames: Map<string, string>;
  /** Credential names the scan knows. */
  names: Set<string>;
}

/** What one matched line shows of the key; undefined when nothing. */
export function sight({
  obj,
  texts,
  pairs = [],
  needles,
  commands,
  toolNames,
  names,
}: LineView): Seen | undefined {
  const blocks = blocksOf(obj);
  const block =
    blocks.find((b) => holds(JSON.stringify(b), needles)) ??
    blocks.find((b) => b.type === "tool_result" || b.type === "tool_use");
  let tool: unknown;
  let command: string | undefined;
  if (block?.type === "tool_use") {
    tool = block.name;
    if (typeof block.input?.command === "string")
      command = block.input.command.slice(0, MAX_COMMAND_LENGTH);
  } else if (block?.type === "tool_result") {
    const id = String(block.tool_use_id);
    tool = toolNames.get(id);
    command = commands.get(id);
  }

  const program =
    tool === "Read"
      ? "file read"
      : tool === "Bash" && command !== undefined
        ? commandProgram(command, needles)
        : undefined;

  const found = new Set<string>();
  const hosts = new Set<string>();
  for (const [key, value] of pairs) {
    const name = knownName(key, names);
    if (name && holds(value, needles)) found.add(name);
  }
  for (const text of texts) {
    if (!holds(text, needles)) continue;
    for (const needle of needles) namesBefore(text, needle, names, found);
    // Only the value's own line: a URL elsewhere in a file says nothing.
    for (const line of text.split("\n"))
      if (holds(line, needles)) for (const h of hostsIn(line)) hosts.add(h);
  }
  if (tool === "Bash" && command !== undefined) {
    const own = segments(command).filter((p) => holds(p, needles));
    const near = own.flatMap(hostsIn);
    for (const h of near.length > 0 ? near : hostsIn(command)) hosts.add(h);
  }

  const seen: Seen = {
    ...(program ? { program } : {}),
    ...(found.size > 0 ? { names: [...found] } : {}),
    ...(hosts.size > 0 ? { hosts: [...hosts] } : {}),
  };
  return Object.keys(seen).length > 0 ? seen : undefined;
}

// ─── Destinations ────────────────────────────────────────────────────────────

/** Whether a host name holds part of a matched value. */
export type HostGuard = (host: string) => boolean;

/** Shortest and longest run of a value that a host name is checked for. */
const MIN_RUN = 5;
const MAX_RUN = 8;

/**
 * Looks for any run of 8 characters of a value (all of a shorter one), as
 * written or encoded, whatever the case and with dots and hyphens or without:
 * much stricter than a reportable piece, since hiding a host costs little.
 */
export function hostGuard(values: Iterable<string>): HostGuard {
  const forms = new Set<string>();
  const add = (text: string) => {
    const lower = text.toLowerCase();
    forms.add(lower);
    forms.add(lower.replace(/[.-]/g, ""));
  };
  for (const value of new Set(values)) {
    // The parts of a compound value, such as the password of `user:password`.
    const parts = value.split(/[\s:;,@/?&=|"']+/);
    const all = [value, normalizeValue(value), pieceSource(value) ?? ""];
    for (const v of all.concat(parts)) {
      if (v.length < MIN_RUN) continue;
      add(v);
      add(Buffer.from(v).toString("base64").replace(/=+$/, ""));
      add(Buffer.from(v).toString("base64url"));
      add(Buffer.from(v).toString("hex"));
      // Through bytes: a lone surrogate would throw.
      add(encodeURIComponent(Buffer.from(v).toString()));
    }
  }
  // The host's runs are few, so they are indexed and the forms walked.
  const known = new Map<string, boolean>();
  const holdsRun = (host: string) => {
    const lower = host.toLowerCase();
    const runs = new Set<string>();
    for (const text of [lower, lower.replace(/[.-]/g, "")])
      for (let size = MIN_RUN; size <= MAX_RUN; size++)
        for (let i = 0; i + size <= text.length; i++)
          runs.add(text.slice(i, i + size));
    for (const form of forms) {
      const size = Math.min(MAX_RUN, form.length);
      if (size < MIN_RUN) continue;
      for (let i = 0; i + size <= form.length; i++)
        if (runs.has(form.slice(i, i + size))) return true;
    }
    return false;
  };
  return (host) => {
    const found = known.get(host) ?? holdsRun(host);
    known.set(host, found);
    return found;
  };
}

/** A label that could be a token nobody searched for. */
function looksSecret(label: string): boolean {
  if (/^[0-9a-f]{12,}$/.test(label)) return true;
  if (label.length > 30 && !label.includes("-")) return true;
  return (
    label.length >= 16 &&
    /\d/.test(label) &&
    /[a-z]/.test(label) &&
    new Set(label).size >= 8 &&
    !label.split("-").every((part) => /^([a-z]*\d{0,4}|v\d+)$/.test(part))
  );
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;

/** What is stored of a host: a category, or the name of a public one. */
export function destinationOf(host: string, guard?: HostGuard): string {
  const h = host.toLowerCase();
  if (h === "::1" || h === "0.0.0.0" || /^(.*\.)?localhost$/.test(h))
    return THIS_MACHINE;
  const ip = IPV4.exec(h);
  if (ip) {
    const [a, b] = [Number(ip[1]), Number(ip[2])];
    if (a === 127) return THIS_MACHINE;
    const local =
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254);
    return local ? IN_CLUSTER : PUBLIC_HOST;
  }
  if (h.includes(":")) return PUBLIC_HOST;
  if (!h.includes(".") || /\.(local|internal|svc|lan)$/.test(h))
    return IN_CLUSTER;
  const labels = h.split(".");
  return h.length > MAX_HOST_LENGTH ||
    !/^[a-z]{2,}$|^xn--/.test(labels.at(-1) as string) ||
    labels.some(looksSecret) ||
    guard?.(h)
    ? PUBLIC_HOST
    : h;
}

// ─── Facts ───────────────────────────────────────────────────────────────────

/** Words of at most 14 letters each, cased and pronounceable as words are. */
function isPlainWords(text: string): boolean {
  if (!/^[A-Za-z]+(?:[ _.-]+[A-Za-z]+)*[.!?]?$/.test(text)) return false;
  return text
    .split(/[ _.!?-]+/)
    .filter(Boolean)
    .every(
      (w) =>
        w.length <= 14 &&
        /^([a-z]+|[A-Z][a-z]*|[A-Z]+)$/.test(w) &&
        /[aeiouy]/i.test(w) &&
        !/[bcdfghjklmnpqrstvwxz]{5}/i.test(w),
    );
}

export function shapeOf(value: string): Shape {
  // Without the escapes a value has in a transcript file.
  const text = value
    .replace(/\\+\//g, "/")
    .replace(/\\+[nrt"']/g, " ")
    .trim();
  const length = text.length;
  if (isPlainWords(text)) return { length, look: "plain words" };
  const distinct = new Set(text).size;
  const random =
    /[A-Za-z]/.test(text) && distinct >= (/\d/.test(text) ? 8 : 12);
  return random ? { length, look: "random-looking" } : { length };
}

/** The names of the settings that hold a value. */
export function holdersOf(
  value: string,
  env: Record<string, string | undefined>,
): string[] {
  const own = normalizeValue(value);
  return Object.keys(env).filter((name) => {
    const v = env[name];
    if (!v) return false;
    const other = normalizeValue(v);
    // A short value inside a longer setting may be any word.
    return other === own || (own.length >= 16 && other.includes(own));
  });
}

/**
 * Whether the agent still uses a value that was found, going by its settings.
 * `names` are those the value was seen beside. A credential the broker holds
 * cannot be compared, so it is never a `no`.
 */
export function keyInUse(
  value: string,
  names: string[],
  env: Record<string, string | undefined>,
): InUse {
  if (holdersOf(value, env).length > 0) return "yes";
  const vars = names.filter((n) => !HEADERS.includes(n));
  const brokered = (v: string | undefined) => !v || isBrokerPlaceholder(v);
  if (vars.length > 0)
    return vars.some((n) => brokered(env[n])) ? "not known" : "no";
  return Object.values(env).some((v) => v && isBrokerPlaceholder(v))
    ? "not known"
    : "no";
}

/** Unique and bounded; the filler is listed only when there is nothing else. */
function listed<T extends string>(items: T[], filler?: T): T[] {
  const all = [...new Set(items)];
  const real = all.filter((i) => i !== filler);
  return (real.length > 0 || !filler ? real : [filler]).slice(0, MAX_LISTED);
}

export function factsFrom(
  seen: (Seen | undefined)[],
  { inUse, shape, missing }: { inUse: InUse; shape?: Shape; missing?: number },
  guard?: HostGuard,
): KeyFacts {
  return {
    programs: listed<Program>(
      seen.map((s) => s?.program ?? "other"),
      "other",
    ),
    names: listed(seen.flatMap((s) => s?.names ?? [])),
    destinations: listed(
      seen.flatMap((s) => s?.hosts ?? []).map((h) => destinationOf(h, guard)),
      NONE_SEEN,
    ),
    ...shape,
    ...(missing === undefined ? {} : { missing }),
    inUse,
  };
}

/** Where `fresh` and `stored` saw a key; its state is that of `fresh`. */
export function mergeFacts(fresh: KeyFacts, stored?: KeyFacts): KeyFacts {
  return {
    ...fresh,
    programs: listed(
      fresh.programs.concat(stored?.programs ?? []),
      "other" as Program,
    ),
    names: listed(fresh.names.concat(stored?.names ?? [])),
    destinations: listed(
      fresh.destinations.concat(stored?.destinations ?? []),
      NONE_SEEN,
    ),
  };
}

/** Facts as stored on a task; anything not of the lists above is ignored. */
export function parseFacts(
  raw: unknown,
  guard?: HostGuard,
): KeyFacts | undefined {
  const f = raw as Partial<Record<keyof KeyFacts, unknown>> | null | undefined;
  const inUse = IN_USE.find((v) => v === f?.inUse);
  if (!f || !inUse) return undefined;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  const count = (v: unknown) =>
    Number.isInteger(v) && (v as number) >= 0 ? (v as number) : undefined;
  const length = count(f.length);
  const look = LOOKS.find((v) => v === f.look);
  const missing = count(f.missing);
  return {
    programs: listed(
      strings(f.programs).filter((p): p is Program =>
        (PROGRAMS as readonly string[]).includes(p),
      ),
    ),
    names: listed(
      strings(f.names).filter((n) => /^[A-Za-z0-9_-]{1,80}$/.test(n)),
    ),
    destinations: listed(
      strings(f.destinations).flatMap((d) => {
        if (CATEGORIES.includes(d)) return [d];
        return HOST.test(d) ? [destinationOf(d, guard)] : [];
      }),
    ),
    ...(length === undefined ? {} : { length }),
    ...(look ? { look } : {}),
    ...(missing === undefined ? {} : { missing }),
    inUse,
  };
}

/** Facts with their names and host names passed through `clean`. */
export function cleanFacts(
  facts: KeyFacts,
  clean: (text: string) => string,
): KeyFacts {
  return {
    ...facts,
    names: facts.names.map(clean),
    destinations: facts.destinations.map((d) =>
      CATEGORIES.includes(d) ? d : clean(d),
    ),
  };
}

export function factsText(f: KeyFacts): string {
  const value = [
    ...(f.length === undefined ? [] : [`${f.length} characters`]),
    ...(f.look ? [f.look] : []),
    ...(f.missing === undefined
      ? []
      : [`${f.missing} characters missing from what was found`]),
  ].join(", ");
  return [
    `program: ${f.programs.join(", ") || "other"}`,
    `name: ${f.names.join(", ") || NONE_SEEN}`,
    `destination: ${f.destinations.join(", ") || NONE_SEEN}`,
    ...(value ? [`value: ${value}`] : []),
    `still in use: ${f.inUse}`,
  ].join("; ");
}

export interface Verdict {
  verdict: "real debt" | "false alarm";
  /** What is still open, when the facts do not settle it. */
  question?: string;
}

/** `own`: the match is of one of the agent's own values. */
export function verdictOf(
  facts: KeyFacts | undefined,
  { own }: { own: boolean },
): Verdict {
  if (own) return { verdict: "real debt" };
  if (facts?.look === "plain words") return { verdict: "false alarm" };
  return {
    verdict: "real debt",
    question:
      facts?.inUse === "no"
        ? "does the provider still accept this value? The agent's settings do not hold it, and the patrol does not test it."
        : "is this a key the agent still uses, and does the provider still accept it? The patrol cannot compare or test it.",
  };
}

/** False alarm only when every key the task ever held is listed as one. */
export function ruleVerdict(
  keys: { facts?: KeyFacts }[],
  total: number,
): Verdict {
  const verdicts = keys.map((k) =>
    verdictOf(k.facts, { own: k.facts?.inUse === "yes" }),
  );
  if (
    keys.length > 0 &&
    total <= keys.length &&
    verdicts.every((v) => v.verdict === "false alarm")
  )
    return { verdict: "false alarm" };
  const open = verdicts.find((v) => v.question);
  if (keys.some((k) => k.facts?.inUse === "yes"))
    return { verdict: "real debt" };
  return {
    verdict: "real debt",
    question:
      open?.question ??
      "are the keys that are not listed here plain words too?",
  };
}
