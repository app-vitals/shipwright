#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/leak-scan/patrol.ts
 *
 * Leak-patrol runner. Builds the secret map from process.env (the agent's
 * `secretKeys` and `exposedSecretKeys`, credential-named variables and model
 * sign-in values), scans
 * Claude Code transcripts since the last run for those values, cut-off pieces of
 * them and random-looking values assigned to credential names, and
 * files ONE HITL task per leaked env var, plus one per gitleaks rule; both are
 * updated while they stay open. Each states a verdict, facts about each key
 * from fixed lists (see facts.ts; no transcript text is copied), the risk and a
 * recommendation. A key whose task was closed is remembered by
 * fingerprint and not filed again, unless its value is still in the agent's
 * settings. Agent-scoped: tasks carry no repo and
 * are assigned to the agent. Gitleaks matches that are examples, placeholders,
 * masked, fixtures or API feature names, or whose format proves them fake (a
 * git object or pinned Action commit id among them), are
 * dropped and counted, unless they hold a piece of a searched value. Never prints,
 * logs or persists a secret value: matched values live in memory only and are
 * cut out of any text a task quotes, and every task body is checked against them
 * and the secret map before writing.
 *
 * CLI (called by skills/leak-scan/SKILL.md):
 *   bun patrol.ts [--since ISO] [--projects DIR] [--cron NAME] [--dry-run]
 * Prints a one-line summary. Without --since, the window starts at the
 * startedAt of the cron's last completed run (agent cron run log).
 */

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveRepoDirs, resolveWorkspacePath } from "../check-helpers.ts";
import { readAncestorEnv } from "./ancestor-env.ts";
import {
  classify,
  type DropReason,
  disproven,
  isBrokerPlaceholder,
  maskValue,
  normalizeValue,
  pieceSource,
} from "./classify.ts";
import {
  cleanFacts,
  factsFrom,
  factsText,
  GUESSABLE_CHARS,
  type HostGuard,
  holdersOf,
  hostGuard,
  type InUse,
  type KeyFacts,
  keyInUse,
  mergeFacts,
  parseFacts,
  ruleVerdict,
  shapeOf,
  type Verdict,
  verdictOf,
} from "./facts.ts";
import { gitObjectLookup } from "./git-objects.ts";
import {
  type FactsOf,
  type GitleaksFinding,
  type GitleaksGroup,
  groupByRule,
  type LeakKey,
  type RunCmd,
  sweepTranscripts,
} from "./gitleaks.ts";
import { managedPlace } from "./managed-names.ts";
import { pinnedCommitLookup } from "./pinned-actions.ts";
import {
  buildForms,
  type Finding,
  isScannableSecret,
  listTranscripts,
  MIN_SECRET_LENGTH,
  pieceFinder,
  readableTranscripts,
  scanTranscripts,
} from "./scanner.ts";

export const DEFAULT_CRON_ID = "leak-patrol";
export const TASK_SOURCE = "leak-scan";
export const ROTATE_COMMAND = "rotate-leaked-key";

/** A task in one of these statuses is a closed leak cycle; anything else is active. */
export const TERMINAL_STATUSES = new Set([
  "done",
  "closed",
  "cancelled",
  "deployed",
  "released",
  "merged",
]);

/** All that is read of an earlier task. */
const TASK_FIELDS = "status,createdAt,metadata";

/**
 * Rules this sweep does not file, only counts: they match most transcripts.
 * Betterleaks v2 has split passwords and URI credentials off `generic-api-key`.
 */
export const IGNORED_RULES = new Set([
  "generic-api-key",
  "generic-password",
  "generic-credential-uri",
]);

/** Most sessions, locations or keys a task lists, so its size stays bounded. */
export const MAX_EXAMPLES = 20;

/** Most fingerprints a task remembers, newest first; older ones are unknown. */
export const MAX_FINGERPRINTS = 400;

const MAX_NAME_LENGTH = 80;
/** Stands in for a matched value. */
const HIDDEN = "[***]";
/** Shorter matched values are not looked for: they occur in any text. */
const MIN_HIDDEN_LENGTH = 5;
const DROP_REASONS: DropReason[] = [
  "example",
  "masked",
  "placeholder",
  "fixture",
  "feature_name",
  "bad_checksum",
  "bad_private_key",
  "bad_jwt",
  "git_object",
];

export interface LeakMetadata {
  agentId: string;
  /** Set for env-var leaks; absent for gitleaks rule findings. */
  envVar?: string;
  /** Gitleaks rule id; set only for gitleaks sweep findings. */
  rule?: string;
  /** Unique file:line matches in total. */
  locationCount?: number;
  /** At most MAX_EXAMPLES of them, newest first. */
  locations?: { file: string; line: number }[];
  /** At most MAX_EXAMPLES distinct keys, newest first; rule tasks only. */
  keys?: LeakKey[];
  /** Distinct keys in total; approximate past MAX_EXAMPLES. */
  keyCount?: number;
  firstSeen: string;
  /** Run that last added to the totals. */
  lastSeen?: string;
  sessionCount?: number;
  /** At most MAX_EXAMPLES, newest first. */
  sessions: string[];
  /** Env-var tasks only. */
  sources?: string[];
  /** locationCount is a lower bound: the task was filed without one. */
  partialPlaces?: boolean;
  /** One-way hashes of the keys held, never the values; see MAX_FINGERPRINTS. */
  fingerprints?: string[];
  /** The task has held keys that are not in `fingerprints`. */
  partialFingerprints?: boolean;
  /** Ids of closed tasks whose key is still in the agent's settings. */
  notReplaced?: string[];
  /** Env-var tasks only: the value is a secrets-store secret. */
  exposed?: boolean;
  /** Only a piece of the value was found: characters it is short of. */
  missing?: number;
  /** Of that piece, so a later run that finds less can still show it. */
  last4?: string;
  /** Only values next to the name were found, none of them the current one. */
  byName?: boolean;
  /** Env-var tasks only; a rule task has them on each of `keys`. */
  facts?: KeyFacts;
}

export interface LeakGroup {
  envVar: string;
  firstSeen: string;
  sessions: string[];
  /** Distinct file:line places. */
  places: number;
  /** All of them, newest first. */
  locations: { file: string; line: number }[];
  sources: string[];
}

export interface StoreTask {
  id?: string;
  status?: string;
  createdAt?: string;
  metadata?: { leakPatrol?: Partial<LeakMetadata> } | null;
}

export interface CronRun {
  startedAt?: unknown;
  outcome?: unknown;
  skipped?: unknown;
}

/**
 * startedAt of the newest completed, non-skipped run; undefined when there is
 * none (first run, or only failed/skipped/running runs), which scans everything.
 */
export function pickSince(runs: CronRun[]): string | undefined {
  let best: { at: string; ms: number } | undefined;
  for (const r of runs) {
    if (r?.outcome !== "completed" || r.skipped === true) continue;
    if (typeof r.startedAt !== "string") continue;
    const ms = Date.parse(r.startedAt);
    if (Number.isNaN(ms)) continue;
    if (!best || ms > best.ms) best = { at: r.startedAt, ms };
  }
  return best?.at;
}

/**
 * The transcripts changed after `since`, and any whose date cannot be read; all
 * of them without a `since`.
 */
export function selectTranscripts(
  files: string[],
  since: string | undefined,
  mtimeMs: (file: string) => number = (file) => statSync(file).mtimeMs,
): string[] {
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  if (Number.isNaN(sinceMs)) return files;
  return files.filter((file) => {
    try {
      return mtimeMs(file) > sinceMs;
    } catch {
      return true;
    }
  });
}

const CREDENTIAL_SEGMENTS = new Set(["TOKEN", "KEY", "SECRET"]);
/** Name endings that say the value identifies or locates something. */
const LOCATOR_NAME = /_(IDS?|URL|URI|PATH|FILE|DIR|NAME|HOST|ENDPOINT)$/i;
const URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\//i;
/**
 * A path under a usual top-level directory. Any slash-separated text is not
 * enough: an encoded value can start with "/" and hold more of them.
 */
const PATH_VALUE =
  /^\/(app|data|dev|etc|home|mnt|opt|private|proc|root|run|secrets|srv|tmp|usr|var|workspace|Users)\/[^\s]+$/;

/** Whether a whole underscore-separated part of the name marks a credential. */
export function isCredentialName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper.includes("PASSWORD") ||
    upper.split("_").some((part) => CREDENTIAL_SEGMENTS.has(part))
  );
}

/** Whether a variable that is not flagged secret is searched for anyway. */
function isUnflaggedCredential(name: string, value: string): boolean {
  return (
    isCredentialName(name) &&
    !LOCATOR_NAME.test(name) &&
    !URL_VALUE.test(value) &&
    !PATH_VALUE.test(value)
  );
}

/**
 * The names the agent's envs response marks as secret. `exposed` holds the
 * secrets-store secrets delivered into the env (`exposedSecretKeys`, absent on
 * older platforms); they are flagged too, but rotated in the secrets store.
 */
export function secretNames(envs: {
  secretKeys?: unknown;
  exposedSecretKeys?: unknown;
}): { flagged: string[]; exposed: Set<string> } {
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((k): k is string => typeof k === "string") : [];
  const exposed = new Set(strings(envs.exposedSecretKeys));
  return {
    flagged: [...new Set([...strings(envs.secretKeys), ...exposed])],
    exposed,
  };
}

/**
 * name -> value for secret keys, credential-named variables and model sign-in
 * values; short or low-entropy values and the credential broker's placeholder
 * are dropped.
 */
export function buildSecretMap(
  env: Record<string, string | undefined>,
  secretKeys: string[],
): Record<string, string> {
  const flagged = new Set(secretKeys);
  const out: Record<string, string> = {};
  for (const key of new Set([...secretKeys, ...Object.keys(env)])) {
    const v = env[key];
    if (
      typeof v === "string" &&
      (flagged.has(key) || isUnflaggedCredential(key, v)) &&
      isScannableSecret(v) &&
      !isBrokerPlaceholder(v)
    )
      out[key] = v;
  }
  return out;
}

/**
 * The credential names of the agent, whether or not there is a value to search
 * for: a brokered variable holds a placeholder, but its key can still be in an
 * old transcript.
 */
export function knownCredentialNames(
  env: Record<string, string | undefined>,
  secretKeys: string[],
  envNames: Iterable<string>,
): string[] {
  const flagged = new Set(secretKeys);
  return [...new Set([...secretKeys, ...Object.keys(env), ...envNames])]
    .filter(
      (n) => !LOCATOR_NAME.test(n) && (flagged.has(n) || isCredentialName(n)),
    )
    .sort();
}

/**
 * Collapse per-line findings into one group per env var, with its sessions
 * newest first.
 */
export function groupFindings(
  findings: Finding[],
  fallbackTime: string,
): LeakGroup[] {
  const by = new Map<
    string,
    {
      first?: string;
      sessions: Map<string, number>;
      places: Map<string, { file: string; line: number; ms: number }>;
      sources: Set<string>;
    }
  >();
  for (const f of findings) {
    const g = by.get(f.envVar) ?? {
      sessions: new Map<string, number>(),
      places: new Map<string, { file: string; line: number; ms: number }>(),
      sources: new Set<string>(),
    };
    g.sources.add(f.source);
    const ms = f.timestamp ? Date.parse(f.timestamp) : Number.NaN;
    const place = `${f.file}\0${f.line}`;
    g.places.set(place, {
      file: f.file,
      line: f.line,
      ms: Math.max(g.places.get(place)?.ms ?? 0, ms || 0),
    });
    if (f.timestamp && (g.first === undefined || ms < Date.parse(g.first)))
      g.first = f.timestamp;
    g.sessions.set(
      f.sessionId,
      Math.max(g.sessions.get(f.sessionId) ?? 0, ms || 0),
    );
    by.set(f.envVar, g);
  }
  return [...by.entries()]
    .map(([envVar, g]) => ({
      envVar,
      firstSeen: g.first ?? fallbackTime,
      sessions: [...g.sessions]
        .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
        .map(([id]) => id),
      places: g.places.size,
      locations: [...g.places.values()]
        .sort((a, b) => b.ms - a.ms)
        .map(({ file, line }) => ({ file, line })),
      sources: [...g.sources].sort(),
    }))
    .sort((a, b) => a.envVar.localeCompare(b.envVar));
}

export function isActiveLeakTask(
  task: StoreTask,
  agentId: string,
  envVar: string,
): boolean {
  const m = task.metadata?.leakPatrol;
  if (
    !m ||
    m.rule !== undefined ||
    m.envVar !== envVar ||
    m.agentId !== agentId
  )
    return false;
  return !isClosed(task);
}

/**
 * Set aside vars with an active leak task. A closed task never blocks one: a
 * value found by the env-var scan is by definition still in the settings, and
 * judged values found only by their name are dropped before this.
 */
export function dedup(
  groups: LeakGroup[],
  tasks: StoreTask[],
  agentId: string,
): { toFile: LeakGroup[]; skipped: LeakGroup[] } {
  const toFile: LeakGroup[] = [];
  const skipped: LeakGroup[] = [];
  for (const g of groups) {
    (tasks.some((t) => isActiveLeakTask(t, agentId, g.envVar))
      ? skipped
      : toFile
    ).push(g);
  }
  return { toFile, skipped };
}

const FINGERPRINT = /^[0-9a-f]{64}$/;

function isClosed(task: StoreTask): boolean {
  return TERMINAL_STATUSES.has(task.status ?? "");
}

/** maskValue's fingerprint, computed once per value. */
function fingerprinter(): (value: string) => string | undefined {
  const known = new Map<string, string | undefined>();
  return (value) => {
    if (!known.has(value)) known.set(value, maskValue(value).fingerprint);
    return known.get(value);
  };
}

/** Every fingerprint a task holds; anything malformed is ignored. */
function storedFingerprints(task: StoreTask): string[] {
  const m = task.metadata?.leakPatrol;
  const list: unknown[] = Array.isArray(m?.fingerprints) ? m.fingerprints : [];
  return list
    .concat(storedKeys(task).map((k) => k.fingerprint))
    .filter((f): f is string => typeof f === "string" && FINGERPRINT.test(f));
}

/** Whether a fingerprint the task does not list was really never counted. */
function listsEveryKey(task: StoreTask): boolean {
  const m = task.metadata?.leakPatrol;
  return (
    Array.isArray(m?.fingerprints) &&
    m.fingerprints.length < MAX_FINGERPRINTS &&
    !m.partialFingerprints
  );
}

/** Unique, the first MAX_FINGERPRINTS: pass the newest first. */
function boundPrints(prints: (string | undefined)[]): string[] {
  return [...new Set(prints.filter((p): p is string => !!p))].slice(
    0,
    MAX_FINGERPRINTS,
  );
}

export interface LeakMemory {
  /** Fingerprints only closed tasks hold, each with its newest such task id. */
  closed: Map<string, string>;
}

/** What this agent's earlier leak tasks, env-var and gitleaks alike, decided. */
export function leakMemory(tasks: StoreTask[], agentId: string): LeakMemory {
  const mine = tasks
    .filter((t) => t.metadata?.leakPatrol?.agentId === agentId)
    .sort((a, b) => createdMs(b) - createdMs(a));
  const open = new Set(
    mine.filter((t) => !isClosed(t)).flatMap(storedFingerprints),
  );
  const closed = new Map<string, string>();
  for (const t of mine.filter(isClosed))
    for (const print of storedFingerprints(t))
      if (!open.has(print) && !closed.has(print))
        closed.set(print, t.id ?? "unknown");
  return { closed };
}

/**
 * Drop matches of a key whose task was closed, counting distinct values. A
 * value still in the agent's settings was never replaced and is kept.
 */
export function dropJudged(
  findings: GitleaksFinding[],
  memory: LeakMemory,
  settings: string[],
): { kept: GitleaksFinding[]; judged: number } {
  const current = new Set(settings.map(normalizeValue));
  const printOf = fingerprinter();
  const judged = new Set<string>();
  const kept = findings.filter((f) => {
    if (f.value === undefined) return true;
    const print = printOf(f.value);
    if (!print || !memory.closed.has(print)) return true;
    if (current.has(normalizeValue(f.value))) return true;
    judged.add(print);
    return false;
  });
  return { kept, judged: judged.size };
}

/**
 * Drop values found next to a name whose task was closed. Unlike a value
 * match, such a value is not the current one, so a closed task settles it.
 */
function dropJudgedNamed(
  findings: Finding[],
  memory: LeakMemory,
): { kept: Finding[]; judged: number } {
  const judged = new Set<string>();
  const kept = findings.filter((f) => {
    if (!f.byName || !f.fingerprint || !memory.closed.has(f.fingerprint))
      return true;
    judged.add(f.fingerprint);
    return false;
  });
  return { kept, judged: judged.size };
}

/** What one var's matches show of its key, beyond where they are. */
interface KeyEvidence {
  /** Of the current value, when it or a piece of it was found. */
  fingerprint?: string;
  /** Of the pieces and named values found. */
  pieceFingerprints: string[];
  /** Of the current value if found complete, else of `missing`'s or a name's. */
  last4?: string;
  missing?: number;
  /** `missing` without the host, user or path around the secret part. */
  secretMissing?: number;
  byName?: boolean;
}

/** `open`: the task to update, which may already record more of the key. */
function keyEvidence(
  findings: Finding[],
  value: string | undefined,
  open?: StoreTask,
): KeyEvidence {
  const pieces = findings
    .filter((f) => f.missing !== undefined)
    .sort((a, b) => (a.missing as number) - (b.missing as number));
  const named = findings.filter((f) => f.byName);
  const mask = value === undefined ? {} : maskValue(value);
  const stored = open?.metadata?.leakPatrol;
  // A match of a value since replaced says nothing of this one.
  const sameValue =
    !!open &&
    !!mask.fingerprint &&
    storedFingerprints(open).includes(mask.fingerprint);
  const storedComplete =
    sameValue && stored?.missing === undefined && !stored?.byName;
  const complete =
    findings.length > pieces.length + named.length || storedComplete;
  // The longest piece of this value so far, which may be the stored one.
  let piece: { missing?: number; last4?: string } | undefined = pieces[0];
  if (
    sameValue &&
    typeof stored?.missing === "number" &&
    stored.missing < (piece?.missing ?? Number.POSITIVE_INFINITY)
  )
    piece = {
      missing: stored.missing,
      last4: stored.last4?.length === 4 ? stored.last4 : undefined,
    };
  const secret = value === undefined ? undefined : pieceSource(value);
  const secretMissing =
    value === undefined || secret === undefined || piece?.missing === undefined
      ? undefined
      : Math.max(0, piece.missing - (value.length - secret.length));
  return {
    ...(complete || piece ? { fingerprint: mask.fingerprint } : {}),
    pieceFingerprints: boundPrints(
      [...pieces, ...named].map((f) => f.fingerprint),
    ),
    last4: complete ? mask.last4 : (piece ?? named[0])?.last4,
    ...(complete
      ? {}
      : piece
        ? { missing: piece.missing, secretMissing }
        : { byName: true }),
  };
}

/** Ids of the closed tasks, stored or new, whose key is being filed again. */
function notReplacedBy(
  stored: StoreTask | undefined,
  prints: (string | undefined)[],
  memory: LeakMemory | undefined,
): { notReplaced?: string[] } {
  const before = stored?.metadata?.leakPatrol?.notReplaced;
  const ids = prints
    .flatMap((p) => (p ? [memory?.closed.get(p)] : []))
    .concat(Array.isArray(before) ? before : [])
    .filter((id): id is string => typeof id === "string");
  return ids.length > 0
    ? { notReplaced: [...new Set(ids)].slice(0, MAX_EXAMPLES) }
    : {};
}

function notReplacedLines(
  ids: string[] | undefined,
  where = "in the agent's settings",
): string[] {
  if (!ids?.length) return [];
  const tasks = ids.map((id) => `\`${id}\``).join(", ");
  return [
    `A key here was not replaced: it is still ${where}, although its earlier leak task was closed (${tasks}).`,
  ];
}

interface EnvUpdate {
  task: StoreTask;
  /** Only the places the task has not counted yet. */
  group: LeakGroup;
}

/**
 * For vars with an open task (see dedup): update the newest with the matches
 * that are new to it (not among its stored locations, and either untimestamped
 * or written after its lastSeen), or with a value it does not hold yet.
 * `skipped` lists the vars with nothing new.
 */
function dedupEnvFindings(
  groups: LeakGroup[],
  findings: Finding[],
  tasks: StoreTask[],
  agentId: string,
  /** Per var, the fingerprints an open task must hold. */
  prints: Map<string, string[]>,
  now: string,
): { toUpdate: EnvUpdate[]; skipped: LeakGroup[] } {
  const toUpdate: EnvUpdate[] = [];
  const skipped: LeakGroup[] = [];
  for (const g of groups) {
    const open = tasks
      .filter((t) => isActiveLeakTask(t, agentId, g.envVar))
      .sort((a, b) => createdMs(b) - createdMs(a));
    const task = open[0] as StoreTask;
    const known = new Set(
      open.flatMap(storedLocations).map((l) => `${l.file}\0${l.line}`),
    );
    const m = task.metadata?.leakPatrol;
    // A task without lastSeen had counted everything up to its creation.
    const seenMs = Date.parse(
      m?.lastSeen ?? task.createdAt ?? m?.firstSeen ?? "",
    );
    const [fresh] = groupFindings(
      findings.filter(
        (f) =>
          f.envVar === g.envVar &&
          !known.has(`${f.file}\0${f.line}`) &&
          !(f.timestamp && Date.parse(f.timestamp) <= seenMs),
      ),
      now,
    );
    const held = new Set(open.flatMap(storedFingerprints));
    const unheld = !!prints.get(g.envVar)?.some((p) => !held.has(p));
    if (!fresh && !unheld) {
      skipped.push(g);
      continue;
    }
    toUpdate.push({
      task,
      group: {
        ...g,
        sessions: fresh?.sessions ?? [],
        places: fresh?.places ?? 0,
        locations: fresh?.locations ?? [],
      },
    });
  }
  return { toUpdate, skipped };
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function sessionLine(total: number, shown: string[]): string {
  const note =
    total > shown.length ? `, ${shown.length} most recent shown` : "";
  return `Sessions (${total}${note}): ${shown.join(", ")}`;
}

/** `Name, id` for titles, or the id alone when the name is unknown. */
function agentTitle(agentId: string, name?: string): string {
  return name ? `${name}, ${agentId}` : agentId;
}

function agentText(agentId: string, name?: string): string {
  return name ? `${name} (\`${agentId}\`)` : `\`${agentId}\``;
}

function endsIn(last4: string | undefined): string {
  return last4 ? `ends in \`${last4}\`` : "no characters can be shown safely";
}

/** Cuts matched values out of text that does not come from this script. */
type Clean = (text: string) => string;

function cleanStrings<T>(value: T, clean: Clean): T {
  if (typeof value === "string") return clean(value) as T;
  if (Array.isArray(value))
    return value.map((v) => cleanStrings(v, clean)) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, cleanStrings(v, clean)]),
    ) as T;
  return value;
}

/** A setting that holds a value found beside another name. */
interface Holder {
  name: string;
  inEnvSettings: boolean;
  exposed: boolean;
}

interface EnvTaskOptions {
  agentName?: string;
  /** Last 4 characters of the value; unset when it is too short. */
  last4?: string;
  clean?: Clean;
  /** False when the agent's env vars do not list the name. Default true. */
  inEnvSettings?: boolean;
  /** A secrets-store secret delivered into the env. Default false. */
  exposed?: boolean;
  /** See KeyEvidence. */
  missing?: number;
  secretMissing?: number;
  byName?: boolean;
  /** With `byName`: the settings that hold the found value, if any do. */
  heldIn?: Holder[];
  facts?: KeyFacts;
  /** Checks the host names of stored facts again. */
  guard?: HostGuard;
}

/** The fields of the patrol task standard that a task or its update carries. */
type Standard = {
  acceptanceCriteria: string[];
  complexity: number;
  model: "haiku";
};

const NO_TEST =
  "Test decision: no test layer is affected and no test is added or retired, because this changes no code.";

function standard(
  verdict: Verdict["verdict"],
  ...criteria: string[]
): Standard {
  return {
    acceptanceCriteria: (verdict === "false alarm"
      ? [
          "A person checked a listed place and confirmed that the value is not a credential, or revoked it at the provider.",
        ]
      : criteria
    ).concat(NO_TEST),
    // One rotation, no code: the lowest row of the plan-session table.
    complexity: 1,
    model: "haiku",
  };
}

/** The standard's lines, as they open a description. */
function verdictLines(
  { verdict, question }: Verdict,
  evidence: string,
  recommendation: string,
  /** Whether the agent uses the value found. */
  inUse: InUse = "yes",
): string[] {
  const risk =
    verdict === "false alarm"
      ? "if the words are in fact a password, cancelling leaves it exposed; rotating words that are no credential is wasted work."
      : inUse !== "yes"
        ? `if left, anyone who can read the transcripts can use the found value while the provider accepts it; revoking it breaks anything ${inUse === "no" ? "outside the agent " : ""}that still uses it${inUse === "no" ? "" : ", which may be the agent"}.`
        : "if left, anyone who can read the transcripts can use the key; replacing it breaks whatever holds the old value until it has the new one.";
  return [
    `Verdict: ${verdict}`,
    ...(question ? [`Open question: ${question}`] : []),
    `Evidence: ${evidence}`,
    `Risk: ${risk}`,
    `Recommendation: ${recommendation}`,
  ];
}

const FALSE_ALARM =
  "cancel this task after checking one listed place because every value found is plain words, not a key.";

function guessing(missing: number | undefined): string {
  if (missing === undefined) return "";
  if (missing === 0)
    return "; the secret part was found complete, so treat the piece as the whole key";
  return missing <= GUESSABLE_CHARS
    ? `; guessing the other ${missing} characters is practical, so treat the piece as the whole key`
    : `; guessing the other ${missing} characters is not practical, but a longer copy may be elsewhere`;
}

const holderNames = (heldIn: Holder[]) =>
  heldIn.map((h) => `\`${h.name}\``).join(", ");

function envRecommendation(
  envVar: string,
  inUse: InUse,
  missing: number | undefined,
  heldIn: Holder[],
): string {
  const rest = guessing(missing);
  if (heldIn.length > 0)
    return `replace the found value now in ${holderNames(heldIn)} with the Human steps below because the agent still uses it there and it is in the transcripts${rest}.`;
  if (inUse === "yes")
    return `replace \`${envVar}\` now with the Human steps below because the agent still uses this key and it is in the transcripts${rest}.`;
  if (inUse === "no")
    return `check at the provider that the found value is revoked, revoke it if not, and mark this task done because the agent no longer uses it${rest}.`;
  return `revoke the found value at the provider, check that the key in use still works and replace \`${envVar}\` only if it stopped working because the patrol cannot tell whether the agent still uses it${rest}.`;
}

/** How to replace the value, which depends on where it is held. */
function envHumanSteps(
  envVar: string,
  id: string,
  inEnvSettings: boolean,
  exposed: boolean,
): string[] {
  const done =
    "3. Confirm the agent picked up the new value, then mark this task done.";
  if (exposed)
    return [
      `1. Mint a replacement for \`${envVar}\` at the provider and revoke the old value.`,
      "2. Set the new value on the secret in the secrets store: the agent's secrets (Connections tab), or,",
      "   if it comes from an account secret, Settings > Secrets.",
      `   Do not set an env var named \`${envVar}\`: it would override the secret.`,
      `   \`${ROTATE_COMMAND}\` does not apply: it writes an env var on the agent.`,
      done,
    ];
  const mint = `1. Mint a replacement for \`${envVar}\` at the provider and revoke the old value.`;
  const managed = managedPlace(envVar);
  if (managed)
    return [
      mint,
      ...managed.map((line, i) => `${i === 0 ? "2." : "  "} ${line}`),
      `   \`${ROTATE_COMMAND}\` does not apply: the platform refuses this name as an env var.`,
      done,
    ];
  if (inEnvSettings)
    return [
      `1. Mint a replacement for \`${envVar}\` at the provider and revoke the old key.`,
      `2. Run \`${ROTATE_COMMAND} ${id}\` locally and paste the new value at the no-echo prompt.`,
      "   It updates only that key on the agent and releases this task.",
      done,
    ];
  return [
    mint,
    "2. Update the value where it is set: the agent's secrets (Connections tab), an account secret",
    "   (Settings > Secrets), or the environment of the agent's own deployment.",
    `   \`${ROTATE_COMMAND}\` does not apply: it writes an env var on the agent, and this value is not held as one.`,
    done,
  ];
}

function holderPlace({ name, inEnvSettings, exposed }: Holder): string[] {
  if (exposed)
    return [
      "on the secret in the secrets store: the agent's secrets (Connections tab), or,",
      "if it comes from an account secret, Settings > Secrets. Set no env var of that name.",
    ];
  return (
    managedPlace(name) ?? [
      inEnvSettings
        ? "in the agent's env vars."
        : "where it is set: the agent's secrets (Connections tab), an account secret (Settings > Secrets), or the environment of the agent's own deployment.",
    ]
  );
}

/** Where to set new values, one list item per setting. */
function placeLines(settings: Holder[]): string[] {
  return settings.flatMap((h) =>
    holderPlace(h).map(
      (line, i) => `   ${i === 0 ? `- \`${h.name}\`: ` : "  "}${line}`,
    ),
  );
}

/** Where to replace a value that other settings than `envVar` hold. */
function holderHumanSteps(envVar: string, heldIn: Holder[]): string[] {
  return [
    `1. Mint a replacement for the value held in ${holderNames(heldIn)} at the provider and revoke the old value.`,
    "2. Set the new value in each of these settings:",
    ...placeLines(heldIn),
    `   \`${ROTATE_COMMAND}\` does not apply: it would replace \`${envVar}\`, which does not hold this value.`,
    "3. Confirm the agent picked up the new value, then mark this task done.",
  ];
}

/** For a value no setting holds: nothing on the agent is to be replaced. */
function replacedHumanSteps(envVar: string): string[] {
  return [
    "1. Open an example place (do not paste the value anywhere) and check at the provider whether the found value is revoked.",
    "2. Revoke the found value if it is not.",
    `   Do not replace \`${envVar}\`: it holds another value, which this task is not about.`,
    `   \`${ROTATE_COMMAND}\` does not apply: it would replace \`${envVar}\`, which does not hold the found value.`,
    "3. Mark this task done.",
  ];
}

/** For a value that may or may not be the one the agent uses. */
function uncertainHumanSteps(setting: Holder): string[] {
  const name = `\`${setting.name}\``;
  return [
    "1. Open an example place (do not paste the value anywhere) and revoke the found value at the provider if it is not revoked yet.",
    `2. Check that the agent's ${name} still works. The patrol cannot read its value, which may be another one that did not leak.`,
    `3. Only if ${name} stopped working, mint a replacement and set it:`,
    ...placeLines([setting]),
    "   Do not write over a `broker-managed` placeholder: replace the credential the broker holds.",
    `   \`${ROTATE_COMMAND}\` does not apply: it could write over that placeholder.`,
    "4. Mark this task done.",
  ];
}

/** `otherwise`: what to do when the value is a credential after all. */
function falseAlarmSteps(...otherwise: string[]): string[] {
  return [
    "1. Open one example place (do not paste the value anywhere) and check that the value is plain words, not a credential.",
    "2. If so, cancel this task.",
    "3. If it is a credential after all, revoke it at the provider and mark this task done.",
    ...otherwise.map((line) => `   ${line}`),
  ];
}

/** The title, bounded metadata and description of an env-var task. */
function envTaskContent(
  raw: LeakMetadata & { envVar: string },
  id: string,
  {
    agentName,
    last4,
    clean = String,
    inEnvSettings = true,
    exposed = false,
    missing,
    secretMissing = missing,
    byName,
    heldIn: holders = [],
    facts,
  }: EnvTaskOptions,
): Standard & {
  title: string;
  description: string;
  metadata: { leakPatrol: LeakMetadata };
} {
  const { agentId, envVar } = raw;
  // Hashes are not quoted text, and cutting into one would forget its key.
  // Facts are from fixed lists; only their names and hosts are cleaned.
  const { fingerprints, facts: _, ...quoted } = raw;
  const leakPatrol: LeakMetadata = {
    ...cleanStrings(quoted, clean),
    agentId,
    envVar,
    fingerprints,
    ...(exposed ? { exposed } : {}),
    ...(missing === undefined ? {} : { missing, ...(last4 ? { last4 } : {}) }),
    ...(byName ? { byName } : {}),
    ...(facts ? { facts: cleanFacts(facts, clean) } : {}),
  };
  const { sessions, firstSeen, sources = [] } = leakPatrol;
  // When the named variable holds the value too, its own steps apply.
  const heldIn =
    !byName || holders.some((h) => h.name === envVar) ? [] : holders;
  const atLeast = leakPatrol.partialPlaces ? "at least " : "";
  const what = byName ? "A value assigned to" : "Env var";
  let key = endsIn(last4);
  if (missing !== undefined)
    key = `${
      secretMissing === 0
        ? "the complete secret part was found"
        : "only a cut-off piece was found"
    }, ${missing} characters short of the value; ${
      last4 ? `the piece ${key}` : key
    }`;
  else if (byName)
    key = `found next to its name and not the complete current value; ${key}`;
  const shown = leakPatrol.facts;
  // A complete value or a piece is of the current one.
  const inUse: InUse =
    !byName || holders.length > 0 ? "yes" : (shown?.inUse ?? "not known");
  const verdict = verdictOf(shown, { own: inUse === "yes" });
  const falseAlarm = verdict.verdict === "false alarm";
  const [first] = leakPatrol.locations ?? [];
  const evidence = [
    `leak-scan read the transcripts and found it at ${atLeast}${leakPatrol.locationCount} place(s)${
      first ? `, e.g. ${first.file}:${first.line}` : ""
    }`,
    shown ? factsText(shown) : "facts not recorded",
  ].join("; ");
  // What to do, which the title, steps and criteria must agree on.
  const beside = `value found beside ${envVar}`;
  let subject = `Rotate leaked key: ${envVar}`;
  let steps = envHumanSteps(envVar, id, inEnvSettings, exposed);
  let outcome = `Wherever the agent still needs \`${envVar}\`, it holds the new value and works with it.`;
  if (falseAlarm) {
    subject = `Check possible leak: ${beside}`;
    steps = falseAlarmSteps(
      inUse === "no"
        ? `Do not replace \`${envVar}\`: it holds another value.`
        : `Replace \`${envVar}\` only if it stops working after that.`,
      `\`${ROTATE_COMMAND}\` does not apply.`,
    );
  } else if (heldIn.length > 0) {
    subject = `Rotate leaked key: ${beside}`;
    steps = holderHumanSteps(envVar, heldIn);
    outcome = `The agent works with the new value in ${holderNames(heldIn)}.`;
  } else if (inUse === "no") {
    subject = `Revoke leaked key: ${beside}`;
    steps = replacedHumanSteps(envVar);
    outcome = `\`${envVar}\` was not replaced for this task, and the agent still works with it.`;
  } else if (inUse === "not known") {
    subject = `Revoke leaked key: ${beside}`;
    steps = uncertainHumanSteps({ name: envVar, inEnvSettings, exposed });
    outcome = `The agent works with \`${envVar}\`, which was replaced only if it stopped working once the found value was revoked.`;
  }
  const description = [
    `${what} \`${envVar}\` on agent ${agentText(agentId, agentName)} appeared in Claude Code session transcripts.`,
    ...notReplacedLines(
      inUse === "yes" ? leakPatrol.notReplaced : undefined,
      inEnvSettings && !exposed ? undefined : "in use by the agent",
    ),
    "",
    ...verdictLines(
      verdict,
      evidence,
      falseAlarm
        ? FALSE_ALARM
        : envRecommendation(envVar, inUse, secretMissing, heldIn),
      inUse,
    ),
    "",
    `Kind: env var \`${envVar}\``,
    `Source: ${sources.join(", ")}`,
    `Key: ${key}`,
    `Places (file:line): ${atLeast}${leakPatrol.locationCount}`,
    `First seen: ${firstSeen}`,
    sessionLine(leakPatrol.sessionCount ?? sessions.length, sessions),
    "",
    `${falseAlarm ? "" : "Treat the key as compromised. "}The value is deliberately not recorded here.`,
    "",
    "## Human steps",
    "",
    ...steps,
  ].join("\n");
  return {
    title: `${subject} (${agentTitle(agentId, agentName)})`,
    description,
    ...standard(
      verdict.verdict,
      `The value found for \`${envVar}\` is revoked at the provider, or shown never to have worked there.`,
      outcome,
    ),
    metadata: { leakPatrol },
  };
}

export function buildTaskPayload(
  group: LeakGroup,
  opts: EnvTaskOptions & {
    agentId: string;
    cronId: string;
    now: string;
    fingerprint?: string;
    pieceFingerprints?: string[];
    memory?: LeakMemory;
  },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-${slug(group.envVar)}-${stamp}`;
  const prints = [opts.fingerprint, ...(opts.pieceFingerprints ?? [])];
  return {
    id,
    source: TASK_SOURCE,
    originKind: "cron",
    originRef: opts.cronId,
    repo: null,
    assignee: opts.agentId,
    kind: "dev",
    layer: "Background",
    status: "pending",
    hitl: true,
    ...envTaskContent(
      {
        agentId: opts.agentId,
        envVar: group.envVar,
        firstSeen: group.firstSeen,
        lastSeen: opts.now,
        sessionCount: group.sessions.length,
        sessions: group.sessions.slice(0, MAX_EXAMPLES),
        locationCount: group.places,
        locations: group.locations.slice(0, MAX_EXAMPLES),
        sources: group.sources,
        fingerprints: boundPrints(prints),
        ...notReplacedBy(undefined, prints, opts.memory),
      },
      id,
      opts,
    ),
  };
}

/** PATCH body adding `group` (new places only) to an open env-var task. */
export function buildEnvTaskUpdate(
  task: StoreTask,
  group: LeakGroup,
  opts: EnvTaskOptions & {
    agentId: string;
    now: string;
    fingerprint?: string;
    pieceFingerprints?: string[];
    memory?: LeakMemory;
  },
): Record<string, unknown> {
  const m = task.metadata?.leakPatrol ?? {};
  const prints = [opts.fingerprint, ...(opts.pieceFingerprints ?? [])];
  const sessions = Array.isArray(m.sessions) ? m.sessions : [];
  const counted = new Set(sessions);
  const added = group.sessions.filter((s) => !counted.has(s));
  const sessionCount = m.sessionCount ?? sessions.length;
  const partialPlaces = m.partialPlaces || m.locationCount === undefined;
  const facts =
    opts.facts && mergeFacts(opts.facts, parseFacts(m.facts, opts.guard));
  const { metadata, ...content } = envTaskContent(
    {
      agentId: opts.agentId,
      envVar: group.envVar,
      firstSeen: m.firstSeen ?? group.firstSeen,
      lastSeen: opts.now,
      sessionCount: sessionCount + added.length,
      sessions: [...new Set(group.sessions.concat(sessions))].slice(
        0,
        MAX_EXAMPLES,
      ),
      // Each session had at least one place.
      locationCount: (m.locationCount ?? sessionCount) + group.places,
      locations: group.locations
        .concat(storedLocations(task))
        .slice(0, MAX_EXAMPLES),
      sources: [
        ...new Set(
          group.sources.concat(Array.isArray(m.sources) ? m.sources : []),
        ),
      ].sort(),
      ...(partialPlaces ? { partialPlaces } : {}),
      fingerprints: boundPrints([...prints, ...storedFingerprints(task)]),
      ...notReplacedBy(task, prints, opts.memory),
    },
    task.id as string,
    { ...opts, facts },
  );
  // The store merges metadata, so only a null removes what no longer applies.
  const leakPatrol = {
    missing: null,
    last4: null,
    byName: null,
    ...metadata.leakPatrol,
    ...(metadata.leakPatrol.facts
      ? {
          facts: {
            length: null,
            look: null,
            missing: null,
            ...metadata.leakPatrol.facts,
          },
        }
      : {}),
  };
  return { ...content, metadata: { leakPatrol } };
}

export function isActiveRuleTask(
  task: StoreTask,
  agentId: string,
  rule: string,
): boolean {
  const m = task.metadata?.leakPatrol;
  if (!m || m.rule !== rule || m.agentId !== agentId) return false;
  return !isClosed(task);
}

/** Drop matches of IGNORED_RULES, counting them. */
export function dropIgnoredRules(findings: GitleaksFinding[]): {
  kept: GitleaksFinding[];
  ignored: number;
} {
  const kept = findings.filter((f) => !IGNORED_RULES.has(f.rule));
  return { kept, ignored: findings.length - kept.length };
}

export interface RuleUpdate {
  task: StoreTask;
  /** Only the matches the task has not counted yet. */
  group: GitleaksGroup;
}

function storedLocations(task: StoreTask): { file: string; line: number }[] {
  const list = task.metadata?.leakPatrol?.locations;
  return Array.isArray(list)
    ? list.filter(
        (l) => typeof l?.file === "string" && typeof l?.line === "number",
      )
    : [];
}

function createdMs(task: StoreTask): number {
  const at = task.createdAt ?? task.metadata?.leakPatrol?.firstSeen ?? "";
  return Date.parse(at) || 0;
}

/**
 * One open task per agent and rule. A rule with no open task files one. A rule
 * with an open task updates it (the newest, if several) with the matches that
 * are new to it: not among its stored locations, and either untimestamped or
 * written after its lastSeen (a failed run rescans the same lines); or of a key
 * missing from a complete fingerprint list. `skipped` lists open rules with
 * nothing new.
 */
export function dedupRuleFindings(
  findings: GitleaksFinding[],
  tasks: StoreTask[],
  agentId: string,
  factsOf?: FactsOf,
): { toFile: GitleaksGroup[]; toUpdate: RuleUpdate[]; skipped: string[] } {
  const byRule = new Map<string, GitleaksFinding[]>();
  for (const f of findings) {
    const list = byRule.get(f.rule);
    if (list) list.push(f);
    else byRule.set(f.rule, [f]);
  }
  const toFile: GitleaksGroup[] = [];
  const toUpdate: RuleUpdate[] = [];
  const skipped: string[] = [];
  for (const rule of [...byRule.keys()].sort()) {
    const matches = byRule.get(rule) ?? [];
    const open = tasks
      .filter((t) => isActiveRuleTask(t, agentId, rule))
      .sort((a, b) => createdMs(b) - createdMs(a));
    const task = open[0];
    if (!task) {
      toFile.push(...groupByRule(matches, factsOf));
      continue;
    }
    const known = new Set<string>();
    for (const t of open)
      for (const l of storedLocations(t)) known.add(`${l.file}\0${l.line}`);
    const m = task.metadata?.leakPatrol;
    const seenMs = Date.parse(m?.lastSeen ?? m?.firstSeen ?? "");
    const fresh = new Set(
      matches.filter(
        (f) =>
          !known.has(`${f.file}\0${f.line}`) &&
          !(f.timestamp && Date.parse(f.timestamp) <= seenMs),
      ),
    );
    // A key no open task holds is new even at a counted place.
    const held = new Set(open.flatMap(storedFingerprints));
    const complete = open.every(listsEveryKey);
    const printOf = fingerprinter();
    const unheld = (f: GitleaksFinding) => {
      if (!complete || f.value === undefined) return false;
      const print = printOf(f.value);
      return !!print && !held.has(print);
    };
    const [group] = groupByRule(
      matches.filter((f) => fresh.has(f) || unheld(f)),
      factsOf,
    );
    if (!group) {
      skipped.push(rule);
      continue;
    }
    // Totals of places and sessions grow by the fresh matches only.
    const [counted] = groupByRule([...fresh]);
    toUpdate.push({
      task,
      group: {
        ...group,
        sessions: counted?.sessions ?? [],
        locations: counted?.locations ?? [],
      },
    });
  }
  return { toFile, toUpdate, skipped };
}

function keyLine(k: LeakKey): string {
  const places = k.count === 1 ? "1 place" : `${k.count} places`;
  const facts = k.facts ? factsText(k.facts) : "facts not recorded";
  return `- ${k.kind}, from ${k.source}, ${endsIn(k.last4)}, ${places}, e.g. ${k.example}; ${facts}`;
}

/** Under the store's 50,000, with room for metadata others add. */
const METADATA_BUDGET = 48_000;

/** At its fullest a task lists one of each fact, from the oldest key up. */
function fitToStore(leakPatrol: LeakMetadata): void {
  const keys = leakPatrol.keys ?? [];
  for (let i = keys.length - 1; i >= 0; i--) {
    if (JSON.stringify(leakPatrol).length <= METADATA_BUDGET) return;
    const { facts, ...key } = keys[i] as LeakKey;
    if (!facts) continue;
    keys[i] = {
      ...key,
      facts: {
        ...facts,
        programs: facts.programs.slice(0, 1),
        names: facts.names.slice(0, 1),
        destinations: facts.destinations.slice(0, 1),
      },
    };
  }
}

/** The bounded metadata and description of a rule task. */
function ruleTaskContent(
  raw: LeakMetadata & { rule: string },
  { agentName, clean = String }: { agentName?: string; clean?: Clean },
): Standard & {
  description: string;
  metadata: { leakPatrol: LeakMetadata };
} {
  const { agentId, rule } = raw;
  // Hashes are not quoted text, and cutting into one would forget its key.
  const { fingerprints, ...quoted } = raw;
  const leakPatrol: LeakMetadata = {
    ...cleanStrings(quoted, clean),
    agentId,
    rule,
    fingerprints,
    ...(raw.keys
      ? {
          keys: raw.keys.map(({ facts, ...k }) => ({
            ...cleanStrings(k, clean),
            ...(facts ? { facts: cleanFacts(facts, clean) } : {}),
          })),
        }
      : {}),
  };
  fitToStore(leakPatrol);
  const { sessions } = leakPatrol;
  const locations = leakPatrol.locations ?? [];
  const total = leakPatrol.locationCount ?? locations.length;
  const keys = leakPatrol.keys ?? [];
  const keyTotal = leakPatrol.keyCount ?? keys.length;
  const note = keyTotal > keys.length ? `, ${keys.length} newest shown` : "";
  const verdict = ruleVerdict(keys, keyTotal);
  const example = locations[0]
    ? `, e.g. ${locations[0].file}:${locations[0].line}`
    : "";
  let recommendation = FALSE_ALARM;
  if (verdict.verdict === "real debt")
    recommendation = keys.some((k) => k.facts?.inUse === "yes")
      ? "replace the keys listed as still in use first, then revoke the rest, because the agent still depends on them."
      : "identify each key at its example place and revoke it at the provider because the patrol cannot tell whether it still works.";
  const description = [
    `Gitleaks rule \`${rule}\` matched in Claude Code session transcripts on agent ${agentText(agentId, agentName)}.`,
    ...notReplacedLines(leakPatrol.notReplaced),
    "",
    ...verdictLines(
      verdict,
      `leak-scan ran its key sweep over the transcripts: rule \`${rule}\` matched at ${total} place(s)${example}; the facts of each key are under Keys.`,
      recommendation,
    ),
    "",
    `First seen: ${leakPatrol.firstSeen}`,
    `Last seen: ${leakPatrol.lastSeen}`,
    sessionLine(leakPatrol.sessionCount ?? sessions.length, sessions),
    `Places (file:line) in total: ${total}`,
    `Keys (${keyTotal}${note}):`,
    ...keys.map(keyLine),
    "",
    "The matched values are deliberately not recorded here.",
    "",
    "## Human steps",
    "",
    ...(verdict.verdict === "false alarm"
      ? falseAlarmSteps(
          "Mint a replacement where it is still needed. `rotate-leaked-key` does not apply.",
          "Once this task is closed, its keys are not filed again,",
        )
      : [
          "1. Open the example locations and identify each credential (do not paste it anywhere).",
          `   Only examples are listed: run \`betterleaks fs --redact --validate=false --analyze=false\` (or \`gitleaks dir --redact\` where only gitleaks is installed) over the transcripts to find every \`${rule}\` match.`,
          "2. Revoke each one at the provider and mint a replacement where it is still needed.",
          "   `rotate-leaked-key` does not apply: this is not a configured agent env var.",
          "3. Mark this task done, or cancel it for a false alarm. Its keys are then not filed again,",
        ]),
    "   except one still in the agent's settings or too short to recognise. A new key is always filed.",
  ].join("\n");
  return {
    description,
    ...standard(
      verdict.verdict,
      "Each key listed is revoked at its provider, or judged a false alarm.",
      "Wherever the agent still needs one of them, it holds the replacement and works with it.",
    ),
    metadata: { leakPatrol },
  };
}

/** Keys as stored on a task; anything malformed is ignored. */
function storedKeys(task: StoreTask, guard?: HostGuard): LeakKey[] {
  const list = task.metadata?.leakPatrol?.keys;
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (k) =>
        typeof k?.kind === "string" &&
        typeof k?.source === "string" &&
        typeof k?.count === "number" &&
        typeof k?.example === "string",
    )
    .map(({ facts: raw, ...k }) => {
      const facts = parseFacts(raw, guard);
      return facts ? { ...k, facts } : k;
    });
}

/**
 * New keys first, adding the stored count of the same fingerprint. A key with
 * no fingerprint cannot be recognised and is listed again.
 */
function mergeKeys(
  fresh: LeakKey[],
  stored: LeakKey[],
): { keys: LeakKey[]; added: number } {
  const byPrint = new Map(
    stored.flatMap((k) => (k.fingerprint ? [[k.fingerprint, k]] : [])),
  );
  const merged = new Set<LeakKey>();
  let added = 0;
  const first = fresh.map((k) => {
    const old = k.fingerprint ? byPrint.get(k.fingerprint) : undefined;
    if (!old) {
      added++;
      return k;
    }
    merged.add(old);
    return {
      ...k,
      count: k.count + old.count,
      ...(k.facts ? { facts: mergeFacts(k.facts, old.facts) } : {}),
    };
  });
  return { keys: first.concat(stored.filter((k) => !merged.has(k))), added };
}

export function buildRuleTaskPayload(
  group: GitleaksGroup,
  opts: {
    agentId: string;
    cronId: string;
    now: string;
    agentName?: string;
    clean?: Clean;
    memory?: LeakMemory;
  },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-gitleaks-${slug(group.rule)}-${stamp}`;
  return {
    id,
    title: `Review leaked credential: ${group.rule} (${agentTitle(opts.agentId, opts.agentName)})`,
    source: TASK_SOURCE,
    originKind: "cron",
    originRef: opts.cronId,
    repo: null,
    assignee: opts.agentId,
    kind: "dev",
    layer: "Background",
    status: "pending",
    hitl: true,
    ...ruleTaskContent(
      {
        agentId: opts.agentId,
        rule: group.rule,
        firstSeen: opts.now,
        lastSeen: opts.now,
        sessionCount: group.sessions.length,
        sessions: group.sessions.slice(0, MAX_EXAMPLES),
        locationCount: group.locations.length,
        locations: group.locations.slice(0, MAX_EXAMPLES),
        keyCount: group.keys.length,
        keys: group.keys.slice(0, MAX_EXAMPLES),
        fingerprints: boundPrints(group.keys.map((k) => k.fingerprint)),
        ...notReplacedBy(
          undefined,
          group.keys.map((k) => k.fingerprint),
          opts.memory,
        ),
      },
      opts,
    ),
  };
}

/**
 * PATCH body adding `group` (new matches only) to an open rule task. Also
 * bounds a task filed before the caps, which stored every location and no
 * counts. The session count is approximate past MAX_EXAMPLES: only the stored
 * sessions can be recognised as already counted.
 */
export function buildRuleTaskUpdate(
  task: StoreTask,
  group: GitleaksGroup,
  opts: {
    agentId: string;
    now: string;
    agentName?: string;
    clean?: Clean;
    memory?: LeakMemory;
    guard?: HostGuard;
  },
): Record<string, unknown> {
  const m = task.metadata?.leakPatrol ?? {};
  const locations = storedLocations(task);
  const sessions = Array.isArray(m.sessions) ? m.sessions : [];
  const counted = new Set(sessions);
  const added = group.sessions.filter((s) => !counted.has(s));
  const oldKeys = storedKeys(task, opts.guard);
  const { keys, added: newKeys } = mergeKeys(group.keys, oldKeys);
  return ruleTaskContent(
    {
      agentId: opts.agentId,
      rule: group.rule,
      firstSeen: m.firstSeen ?? opts.now,
      lastSeen: opts.now,
      sessionCount: (m.sessionCount ?? sessions.length) + added.length,
      sessions: [...new Set(group.sessions.concat(sessions))].slice(
        0,
        MAX_EXAMPLES,
      ),
      locationCount:
        (m.locationCount ?? locations.length) + group.locations.length,
      locations: group.locations.concat(locations).slice(0, MAX_EXAMPLES),
      keyCount: (m.keyCount ?? oldKeys.length) + newKeys,
      keys: keys.slice(0, MAX_EXAMPLES),
      fingerprints: boundPrints(
        group.keys.map((k) => k.fingerprint).concat(storedFingerprints(task)),
      ),
      ...(Array.isArray(m.fingerprints) && !m.partialFingerprints
        ? {}
        : { partialFingerprints: true }),
      ...notReplacedBy(
        task,
        group.keys.map((k) => k.fingerprint),
        opts.memory,
      ),
    },
    opts,
  );
}

/**
 * One value belongs to one rule, so it is reported once: the first of the rule
 * names it matched. Call after dropIgnoredRules.
 */
export function assignOneRule(findings: GitleaksFinding[]): GitleaksFinding[] {
  const owner = new Map<string, string>();
  for (const f of findings) {
    if (f.value === undefined) continue;
    const key = normalizeValue(f.value);
    const rule = owner.get(key);
    if (rule === undefined || f.rule < rule) owner.set(key, f.rule);
  }
  return findings.map((f) =>
    f.value === undefined
      ? f
      : { ...f, rule: owner.get(normalizeValue(f.value)) as string },
  );
}

/**
 * Whether a matched value holds one of `secrets`, in a form the env-var scan
 * knows or as a reportable piece of it.
 */
function holdsValueOf(secrets: string[]): (match: string) => boolean {
  const finders = secrets.flatMap((v) =>
    [v, pieceSource(v), normalizeValue(v)]
      .filter((p): p is string => !!p)
      .map(pieceFinder),
  );
  const forms = secrets.flatMap(buildForms);
  return (match) => {
    // As written, unescaped, and without line breaks and armor.
    const readings = [
      match,
      match.replace(/\\+\//g, "/").replace(/\\+[nrt]/g, "\n"),
      normalizeValue(match),
    ];
    return readings.some(
      (r) =>
        forms.some((f) => r.includes(f)) ||
        finders.some((find) => find(r) !== undefined),
    );
  };
}

/** A git object of a checked-out repo, or an Action commit one of them pins. */
function commitLookup(repos: string[]): (hex: string) => boolean {
  const isObject = gitObjectLookup(repos);
  const isPinned = pinnedCommitLookup(repos);
  return (hex) => isObject(hex) || isPinned(hex);
}

/**
 * Drop matches whose value is not a leaked key, counting them by reason. A value
 * that holds a piece of one of `secrets` is never dropped.
 */
export function dropFalseMatches(
  findings: GitleaksFinding[],
  {
    secrets = [],
    isGitObject,
  }: { secrets?: string[]; isGitObject?: (hex: string) => boolean } = {},
): {
  kept: GitleaksFinding[];
  dropped: Partial<Record<DropReason, number>>;
} {
  const dropped: Partial<Record<DropReason, number>> = {};
  const isOwn = holdsValueOf(secrets);
  const kept = findings.filter((f) => {
    if (f.value === undefined) return true;
    const { value, rule, lineType, followers } = f;
    const why =
      classify(value, { lineType }) ??
      disproven(value, { rule, followers, isGitObject });
    if (!why || isOwn(value)) return true;
    dropped[why] = (dropped[why] ?? 0) + 1;
    return false;
  });
  return { kept, dropped };
}

/** Every form of the given values that a task must not contain. */
function forbiddenForms(values: string[], minLength: number): Set<string> {
  const out = new Set<string>();
  for (const value of values)
    for (const v of [value, normalizeValue(value)])
      for (const form of [v, JSON.stringify(v).slice(1, -1)])
        if (form.length >= minLength) out.add(form);
  return out;
}

/**
 * Matched values come from untrusted transcripts and can be ordinary words, so
 * they are cut out rather than failing the run, which would stop all filing.
 */
function hideValues(matched: Set<string>): Clean {
  const forms = [...matched].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const form of forms) out = out.replaceAll(form, HIDDEN);
    // A value as escaped in the transcript shows up only once serialized.
    const json = JSON.stringify(out);
    return forms.some((form) => json.includes(form)) ? HIDDEN : out;
  };
}

/**
 * The per-task check behind hideValues. A body that still holds a matched value
 * is replaced by one with all quoted text hidden, so the leak is still filed.
 * Words of this script's own text are in both versions and do not count.
 */
function withoutMatches<O extends { agentName?: string; clean: Clean }, T>(
  render: (opts: O) => T,
  opts: O,
  matched: Set<string>,
): T {
  const body = render(opts);
  const bare = render({
    ...opts,
    agentName: opts.agentName && HIDDEN,
    clean: () => HIDDEN,
  });
  const text = JSON.stringify(body);
  const ownText = JSON.stringify(bare);
  for (const form of matched)
    if (text.includes(form) && !ownText.includes(form)) return bare;
  return body;
}

export function formatSummary(result: PatrolResult): string {
  const { metrics: m } = result;
  const reasons = DROP_REASONS.filter((r) => m[`dropped_${r}`]).map(
    (r) => `${r} ${m[`dropped_${r}`]}`,
  );
  const why = reasons.length > 0 ? ` (${reasons.join(", ")})` : "";
  return `LEAK SCAN: ${m.leaked} leaked, ${m.rules} gitleaks rule(s), ${result.filed.length} filed, ${result.updated.length} updated, ${result.skipped.length} skipped, ${m.already_judged} already judged, ${m.ignored} generic match(es) ignored, ${m.dropped} dropped${why}`;
}

// ─── Runner ──────────────────────────────────────────────────────────────────

export interface PatrolDeps {
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  /** Directory holding Claude Code project transcripts. */
  projectsDir: string;
  /** Only look at transcript lines newer than this ISO timestamp. */
  since?: string;
  dryRun?: boolean;
  cronId?: string;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Command runner for the key sweep (tests inject a fake). */
  runCmd?: RunCmd;
  /** Sign-in variables held by parent processes; `env` wins over them. */
  ancestorEnv?: () => Record<string, string>;
  /** Directories of the checked-out repos, for the git object and pinned Action checks. */
  repoDirs?: () => string[];
}

export interface PatrolResult {
  outcome: "ok" | "no_op" | "failed";
  metrics: Record<string, number>;
  filed: string[];
  /** Ids of open tasks given new totals. */
  updated: string[];
  skipped: string[];
}

function required(env: PatrolDeps["env"], key: string): string {
  const v = (env[key] ?? "").trim();
  if (!v) throw new Error(`${key} is required`);
  return v;
}

async function getJson(
  fetchFn: typeof fetch,
  url: string,
  token: string,
): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  // Status only: response bodies/URLs are never echoed.
  if (!res.ok) throw new Error(`GET ${new URL(url).pathname} -> ${res.status}`);
  return res.json();
}

/**
 * All of this agent's leak tasks, closed ones included. Throws unless every one
 * was read: filing without the comparison would refile judged keys.
 */
export async function fetchLeakTasks(
  fetchFn: typeof fetch,
  base: string,
  token: string,
  agentId: string,
): Promise<StoreTask[]> {
  const out: StoreTask[] = [];
  const cursors = new Set<string>();
  let total: number | undefined;
  let cursor: string | undefined;
  do {
    const q = new URLSearchParams({
      assignee: agentId,
      source: TASK_SOURCE,
      fields: TASK_FIELDS,
      limit: "1000",
    });
    if (cursor) q.set("cursor", cursor);
    const data = (await getJson(fetchFn, `${base}/tasks?${q}`, token)) as {
      tasks?: unknown;
      total?: unknown;
      nextCursor?: unknown;
      scopeDegraded?: unknown;
    } | null;
    // A failed scope lookup answers 200 with an empty list and a total of 0.
    if (data?.scopeDegraded === true)
      throw new Error("GET /tasks returned a degraded agent scope");
    if (!Array.isArray(data?.tasks))
      throw new Error("GET /tasks returned no task list");
    out.push(...(data.tasks as StoreTask[]));
    if (typeof data.total === "number") total ??= data.total;
    const next = data.nextCursor ?? undefined;
    if (next !== undefined) {
      if (typeof next !== "string" || !next)
        throw new Error("GET /tasks returned an unreadable cursor");
      if (cursors.has(next))
        throw new Error("GET /tasks returned a repeated cursor");
      cursors.add(next);
    }
    cursor = next;
  } while (cursor);
  if (total !== undefined && out.length < total)
    throw new Error(`GET /tasks returned ${out.length} of ${total} tasks`);
  return out;
}

/**
 * The agent's name as one short plain line; undefined when unavailable. The
 * platform currently answers an agent token with 403, so tasks carry the id.
 */
async function fetchAgentName(
  fetchFn: typeof fetch,
  apiUrl: string,
  agentId: string,
  apiKey: string,
  log: (msg: string) => void,
): Promise<string | undefined> {
  let why = "request failed";
  try {
    const res = await fetchFn(
      `${apiUrl}/agents/${encodeURIComponent(agentId)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
      },
    );
    why = `status ${res.status}`;
    if (res.ok) {
      const { name } = (await res.json()) as { name?: unknown };
      const clean =
        typeof name === "string"
          ? name
              .replace(/[`\s\p{Cc}]+/gu, " ")
              .trim()
              .slice(0, MAX_NAME_LENGTH)
          : "";
      if (clean) return clean;
      why = "no name";
    }
  } catch {
    // Status only: the error may quote the URL or body.
  }
  log(`warning: agent name lookup failed (${why}); using the agent id`);
  return undefined;
}

/**
 * The leak-patrol cron's SINCE: resolve the cron by id or name, read its run
 * log and take the last completed run's startedAt. Errors propagate so a flaky
 * log never silently widens or narrows the window. A cron that cannot be found
 * logs a warning and returns undefined (scan every transcript).
 */
async function fetchSince(
  fetchFn: typeof fetch,
  apiUrl: string,
  agentId: string,
  apiKey: string,
  cronRef: string,
  log: (msg: string) => void,
): Promise<string | undefined> {
  const base = `${apiUrl}/agents/${encodeURIComponent(agentId)}/crons`;
  const body = (await getJson(fetchFn, base, apiKey)) as unknown;
  const crons = Array.isArray(body)
    ? body
    : ((body as { crons?: unknown } | null)?.crons ?? []);
  const cron = (Array.isArray(crons) ? crons : []).find(
    (c: { name?: unknown; id?: unknown }) =>
      typeof c?.id === "string" && (c.id === cronRef || c.name === cronRef),
  ) as { id: string } | undefined;
  if (!cron) {
    log(
      `warning: cron "${cronRef}" not found by id or name; no SINCE, scanning every transcript`,
    );
    return undefined;
  }
  const runs = (await getJson(
    fetchFn,
    `${base}/${encodeURIComponent(cron.id)}/runs?limit=50`,
    apiKey,
  )) as { items?: unknown };
  return pickSince(Array.isArray(runs?.items) ? (runs.items as CronRun[]) : []);
}

export async function runPatrol(deps: PatrolDeps): Promise<PatrolResult> {
  const log = deps.log ?? (() => {});
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const cronId = deps.cronId ?? DEFAULT_CRON_ID;
  const apiUrl = required(deps.env, "SHIPWRIGHT_API_URL").replace(/\/$/, "");
  const agentId = required(deps.env, "SHIPWRIGHT_AGENT_ID");
  const apiKey = required(deps.env, "SHIPWRIGHT_AGENT_API_KEY");
  const storeUrl = required(deps.env, "SHIPWRIGHT_TASK_STORE_URL").replace(
    /\/$/,
    "",
  );
  const storeToken = required(deps.env, "SHIPWRIGHT_TASK_STORE_TOKEN");

  const envs = (await getJson(
    deps.fetchFn,
    `${apiUrl}/agents/${encodeURIComponent(agentId)}/envs`,
    apiKey,
  )) as { env?: unknown; secretKeys?: unknown; exposedSecretKeys?: unknown };
  // Names only: the values in this response are masked or not needed.
  const envNames = new Set(
    envs.env && typeof envs.env === "object" ? Object.keys(envs.env) : [],
  );
  const { flagged, exposed } = secretNames(envs);
  const env: PatrolDeps["env"] = { ...deps.ancestorEnv?.() };
  for (const [name, value] of Object.entries(deps.env))
    if (value) env[name] = value;
  const secrets = buildSecretMap(env, flagged);
  const zero = { secrets_scanned: Object.keys(secrets).length };
  const hasSecrets = Object.keys(secrets).length > 0;
  const credentialNames = knownCredentialNames(env, flagged, envNames);
  if (hasSecrets) {
    const names = Object.keys(secrets).sort();
    log(`env-var scan covers ${names.length} variable(s): ${names.join(", ")}`);
  } else log("no scannable credential env vars; no values to search for");

  const since =
    deps.since ??
    (await fetchSince(deps.fetchFn, apiUrl, agentId, apiKey, cronId, log));
  // Both scans read these. Checked here, where a failure ends the run.
  const files = readableTranscripts(
    selectTranscripts(listTranscripts(deps.projectsDir), since),
  );
  // Values found next to a name; like gitleaks matches, memory only.
  const named = new Set<string>();
  const scanned = await scanTranscripts(files, secrets, {
    since,
    names: credentialNames,
    onNameValue: (v) => named.add(v),
  });

  let ruleFindings: GitleaksFinding[] = [];
  let ignored = 0;
  // Every matched value, filed or not, for the host name check.
  let swept: string[] = [];
  let dropped: Partial<Record<DropReason, number>> = {};
  try {
    const sweep = sweepTranscripts(
      files,
      deps.runCmd,
      since,
      new Set(credentialNames),
    );
    if (sweep.skipped) log(`${sweep.skipped}; skipping the gitleaks sweep`);
    swept = sweep.findings.flatMap((f) =>
      f.value === undefined ? [] : [f.value],
    );
    let commits: ((hex: string) => boolean) | undefined;
    const real = dropFalseMatches(sweep.findings, {
      secrets: Object.values(secrets),
      isGitObject: (hex) => {
        commits ??= commitLookup(deps.repoDirs?.() ?? []);
        return commits(hex);
      },
    });
    dropped = real.dropped;
    const specific = dropIgnoredRules(real.kept);
    ignored = specific.ignored;
    ruleFindings = assignOneRule(specific.kept);
  } catch (e) {
    log(
      `gitleaks sweep failed; env-var scan continues (${(e as Error).message})`,
    );
  }

  const drops: Record<string, number> = { dropped: 0 };
  for (const [reason, n] of Object.entries(dropped)) {
    drops[`dropped_${reason}`] = n;
    drops.dropped = (drops.dropped ?? 0) + n;
  }
  if (scanned.length === 0 && ruleFindings.length === 0) {
    return {
      outcome: "no_op",
      metrics: {
        ...zero,
        leaked: 0,
        rules: 0,
        already_judged: 0,
        ignored,
        ...drops,
        filed: 0,
        updated: 0,
        skipped: 0,
      },
      filed: [],
      updated: [],
      skipped: [],
    };
  }

  const tasks = await fetchLeakTasks(
    deps.fetchFn,
    storeUrl,
    storeToken,
    agentId,
  );
  const memory = leakMemory(tasks, agentId);
  const unjudged = dropJudged(ruleFindings, memory, Object.values(secrets));
  const rules = new Set(unjudged.kept.map((f) => f.rule)).size;
  const { kept: findings, judged } = dropJudgedNamed(scanned, memory);
  const groups = groupFindings(findings, now);
  const evidence = (name: string, open?: StoreTask) =>
    keyEvidence(
      findings.filter((f) => f.envVar === name),
      secrets[name],
      open,
    );
  // Checks every host name before it is stored.
  const guard = hostGuard([...Object.values(secrets), ...named, ...swept]);
  const namedByPrint = new Map(
    [...named].map((v) => [maskValue(v).fingerprint, v]),
  );
  /** The settings that hold a value found beside `name`. */
  const heldElsewhere = (name: string): string[] => [
    ...new Set(
      findings
        .filter((f) => f.envVar === name && f.byName)
        .flatMap((f) => {
          const value = namedByPrint.get(f.fingerprint);
          return value === undefined ? [] : holdersOf(value, env);
        }),
    ),
  ];
  const envFacts = (name: string, key: KeyEvidence, heldIn: string[]) => {
    const own = findings.filter((f) => f.envVar === name);
    const current = secrets[name];
    const byName = own.filter((f) => f.byName);
    // Not the current value: held elsewhere, gone, or impossible to compare.
    const otherValue = (): InUse => {
      if (heldIn.length > 0) return "yes";
      const held = env[name];
      return held && !isBrokerPlaceholder(held) ? "no" : "not known";
    };
    return factsFrom(
      own.map((f) => f.seen),
      {
        inUse: key.byName ? otherValue() : "yes",
        shape: key.byName
          ? byName[0]?.shape
          : current === undefined
            ? undefined
            : shapeOf(current),
        missing: key.missing,
      },
      guard,
    );
  };
  const holdsOwn = holdsValueOf(Object.values(secrets));
  // A flagged name with no value here cannot be compared either.
  const settings = { ...env };
  for (const name of flagged) settings[name] ||= "broker-managed";
  const factsOf: FactsOf = (value, seen) => {
    const names = seen.flatMap((s) => s?.names ?? []);
    const inUse = holdsOwn(value) ? "yes" : keyInUse(value, names, settings);
    return factsFrom(seen, { inUse, shape: shapeOf(value) }, guard);
  };
  // What an open task must hold. Another length of a piece is not a new key.
  const prints = new Map(
    groups.map((g) => [
      g.envVar,
      boundPrints([
        evidence(g.envVar).fingerprint,
        ...findings
          .filter((f) => f.envVar === g.envVar && f.byName)
          .map((f) => f.fingerprint),
      ]),
    ]),
  );
  const { toFile, skipped: held } = dedup(groups, tasks, agentId);
  const { toUpdate: envToUpdate, skipped } = dedupEnvFindings(
    held,
    findings,
    tasks,
    agentId,
    prints,
    now,
  );
  const {
    toFile: ruleToFile,
    toUpdate,
    skipped: ruleSkipped,
  } = dedupRuleFindings(unjudged.kept, tasks, agentId, factsOf);
  const agentName =
    toFile.length + ruleToFile.length + envToUpdate.length + toUpdate.length > 0
      ? await fetchAgentName(deps.fetchFn, apiUrl, agentId, apiKey, log)
      : undefined;
  const matched = forbiddenForms(
    ruleFindings
      .flatMap((f) => (f.value === undefined ? [] : [f.value]))
      .concat([...named]),
    MIN_HIDDEN_LENGTH,
  );
  const clean = hideValues(matched);
  const task = {
    agentId,
    cronId,
    now,
    agentName: agentName && clean(agentName),
    clean,
    memory,
    guard,
  };
  const envOptions = (name: string, open?: StoreTask) => {
    const key = evidence(name, open);
    const heldIn = key.byName ? heldElsewhere(name) : [];
    return {
      ...key,
      heldIn: heldIn.map((holder) => ({
        name: holder,
        inEnvSettings: envNames.has(holder),
        exposed: exposed.has(holder),
      })),
      facts: envFacts(name, key, heldIn),
      inEnvSettings: envNames.has(name),
      exposed: exposed.has(name),
    };
  };
  const payloads = [
    ...toFile.map((g) =>
      withoutMatches(
        (o) => buildTaskPayload(g, { ...o, ...envOptions(g.envVar) }),
        task,
        matched,
      ),
    ),
    ...ruleToFile.map((g) =>
      withoutMatches((o) => buildRuleTaskPayload(g, o), task, matched),
    ),
  ];
  const updates = [
    ...envToUpdate.map(({ task: open, group }) => ({
      id: open.id as string,
      body: JSON.stringify(
        withoutMatches(
          (o) =>
            buildEnvTaskUpdate(open, group, {
              ...o,
              ...envOptions(group.envVar, open),
            }),
          task,
          matched,
        ),
      ),
    })),
    ...toUpdate.map(({ task: open, group }) => ({
      id: open.id as string,
      body: JSON.stringify(
        withoutMatches(
          (o) => buildRuleTaskUpdate(open, group, o),
          task,
          matched,
        ),
      ),
    })),
  ];
  const body = JSON.stringify(payloads);
  // Every body is checked before the first write.
  const forbidden = forbiddenForms(
    Object.values(secrets).flatMap(buildForms),
    MIN_SECRET_LENGTH,
  );
  // Pieces too, raw and as JSON escapes them.
  const pieces = Object.values(secrets)
    .flatMap((v) => [v, JSON.stringify(v).slice(1, -1)])
    .map(pieceFinder);
  const bodies = [body, ...updates.map((u) => u.body)];
  if (
    bodies.some(
      (b) =>
        [...forbidden].some((v) => b.includes(v)) ||
        pieces.some((find) => find(b) !== undefined),
    )
  )
    throw new Error("refusing to post: payload contains a secret value");
  // The matched values are not needed past this point.
  for (const f of ruleFindings) delete f.value;
  forbidden.clear();
  matched.clear();
  named.clear();
  swept.length = 0;
  namedByPrint.clear();
  if (!deps.dryRun) {
    const write = async (method: string, path: string, json: string) => {
      const res = await deps.fetchFn(`${storeUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${storeToken}`,
          "Content-Type": "application/json",
        },
        body: json,
      });
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}`);
    };
    // New tasks first, so a failed update never holds back a new filing.
    if (payloads.length > 0) await write("POST", "/tasks/bulk", body);
    for (const u of updates)
      await write("PATCH", `/tasks/${encodeURIComponent(u.id)}`, u.body);
  }
  for (const g of skipped)
    log(`Skipping ${g.envVar} — leak task already active`);
  for (const rule of ruleSkipped)
    log(`Skipping gitleaks rule ${rule} — nothing new for its open leak task`);
  for (const p of payloads)
    log(`${deps.dryRun ? "Would file" : "Filed"} ${p.id}`);
  for (const u of updates)
    log(`${deps.dryRun ? "Would update" : "Updated"} ${u.id}`);
  return {
    outcome: "ok",
    metrics: {
      ...zero,
      leaked: groups.length,
      rules,
      already_judged: unjudged.judged + judged,
      ignored,
      ...drops,
      filed: payloads.length,
      updated: updates.length,
      skipped: skipped.length + ruleSkipped.length,
    },
    filed: payloads.map((p) => p.id as string),
    updated: updates.map((u) => u.id),
    skipped: [...skipped.map((g) => g.envVar), ...ruleSkipped],
  };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    const result = await runPatrol({
      env: process.env,
      fetchFn: fetch,
      ancestorEnv: readAncestorEnv,
      repoDirs: () => resolveRepoDirs(resolveWorkspacePath()).map((r) => r.dir),
      projectsDir: arg("--projects") ?? join(homedir(), ".claude", "projects"),
      since: arg("--since"),
      dryRun: argv.includes("--dry-run"),
      cronId: arg("--cron"),
      log: (m) => process.stderr.write(`${m}\n`),
    });
    process.stdout.write(`${formatSummary(result)}\n`);
  } catch (e) {
    process.stderr.write(`leak-scan failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
