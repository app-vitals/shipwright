/**
 * plugins/shipwright/scripts/system-cron-triage.ts
 *
 * Lists the tasks system crons filed that wait for a person, and records what
 * came of them. It records only: it never closes, releases or edits a task
 * beyond its one metadata key, `metadata.systemCronTriage`:
 *
 *   { outcome?, reason?, at?, improvements?: [{ id, area, text, at,
 *     missedBy?, planned?: { session, spec, at }, dropped?: { reason, at } }] }
 *
 * The task store merges that key into the metadata under a row lock, so other
 * keys are untouched. All state is in the store; nothing is kept locally.
 *
 * Waiting means status `blocked` with a `needs-review:`/`needs-plan:` reason,
 * or `hitl` with no unmet dependency. A task with a claim, a start or a PR is
 * left out.
 *
 * `list` puts leak-patrol items first when their stored evidence
 * (`metadata.leakPatrol`) says a key is still in use, then those where that is
 * not known and the verdict is real debt; `early` gives the reason. Everything
 * else follows, oldest first within each group. Missing or unreadable evidence
 * never moves an item.
 *
 * Patrols are the task store's system crons plus AGENT_PATROLS, the agent crons
 * whose tasks also wait for a person. Where GET /system-crons answers 404, custom
 * crons are not checked: `list` warns and still exits 0, and only the built-in
 * and agent patrol names are accepted.
 *
 * Improvement areas (closed list): detection (the patrol missed or misreported
 * a problem), task-text, routing, fix-step, skill (triage itself), platform
 * (task store, scheduler or admin).
 *
 * The store cannot filter on metadata, so `improvements` reads every task's
 * metadata, a small page at a time.
 *
 * CLI (every command also takes --json):
 *   list [--account ID] [--patrol ID] [--repo org/repo] [--me EMAIL]
 *        [--include-others] [--include-held] [--page-size N]
 *   show TASK_ID [--full]
 *   record TASK_ID --expect-status S --outcome O --reason TEXT
 *        [--improvement area=text ...]
 *   missed TASK_ID --patrol ID --text TEXT [--area A]
 *   improvements [--account ID] [--repo org/repo] [--page-size N]
 *   planned REF... (--session S --spec SPEC | --dropped REASON)
 *        REF is TASK_ID#IMPROVEMENT_ID, as `improvements` prints it.
 *
 * Exit 0 ok, 1 store failure or incomplete read, 2 usage or invalid input,
 * 3 the task has moved on (nothing recorded).
 */
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { type Clock, SystemClock } from "./clock.ts";
import { parseFacts, ruleVerdict, verdictOf } from "./leak-scan/facts.ts";
import type { StoreOpts } from "./patrol-close.ts";

export const OUTCOMES = [
  "fixed",
  "released",
  "accepted-risk",
  "wrong",
  "duplicate",
  "held",
] as const;

export const AREAS = [
  "detection",
  "task-text",
  "routing",
  "fix-step",
  "skill",
  "platform",
] as const;

/** The task store's built-in crons (parity is unit tested). */
export const BUILT_IN_PATROLS = [
  "docs-freshness",
  "test-readiness",
  "entropy-patrol",
  "environments",
  "agent-readiness",
  "security-patrol",
  "duplication-patrol",
  "error-patrol",
] as const;

/**
 * Patrols that are agent crons, not task-store system crons, so GET
 * /system-crons does not list them.
 */
export const AGENT_PATROLS = ["leak-patrol", "learn-dream"] as const;

/** Longest reason, improvement text, session or spec. */
export const MAX_TEXT = 500;
/** Most improvements (planned and dropped ones included) on one task. */
export const MAX_IMPROVEMENTS = 20;
const DEFAULT_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 50;
const SHOW_CAP = 4000;

export type Area = (typeof AREAS)[number];
export type Outcome = (typeof OUTCOMES)[number];

export interface Improvement {
  id: string;
  area: string;
  text: string;
  at: string;
  missedBy?: string;
  planned?: { session: string; spec: string; at: string };
  dropped?: { reason: string; at: string };
}

export interface TriageEntry {
  outcome?: string;
  reason?: string;
  at?: string;
  improvements?: Improvement[];
}

export interface NewImprovement {
  area: Area;
  text: string;
  missedBy?: string;
}

export interface TaskRow {
  id: string;
  accountId?: string;
  status: string;
  title?: string;
  repo?: string | null;
  description?: string | null;
  originRef?: string | null;
  blockedReason?: string | null;
  hitl?: boolean | null;
  claimedBy?: string | null;
  startedAt?: string | null;
  pr?: number | null;
  prUrl?: string | null;
  createdAt?: string;
  blockedBy?: Array<{ type: string }>;
  ownerType?: string | null;
  metadata?: unknown;
}

export class UsageError extends Error {}
class StoreError extends Error {
  /** The HTTP status when the store answered with one. */
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}
class MovedOnError extends Error {}

// ─── Pure ─────────────────────────────────────────────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The saved triage entry of a task; {} when there is none. */
function entryOf(metadata: unknown): Record<string, unknown> {
  const entry = isObject(metadata) ? metadata.systemCronTriage : undefined;
  return isObject(entry) ? entry : {};
}

function improvementsOf(entry: Record<string, unknown>): Improvement[] {
  const list = entry.improvements;
  return Array.isArray(list)
    ? (list.filter(isObject) as unknown as Improvement[])
    : [];
}

/** Trimmed, non-empty text of at most MAX_TEXT characters. */
export function boundedText(name: string, value: string | undefined): string {
  const text = value?.trim() ?? "";
  if (text === "") throw new UsageError(`${name} is empty or missing`);
  if (text.length > MAX_TEXT) {
    throw new UsageError(
      `${name} is ${text.length} characters; the limit is ${MAX_TEXT}`,
    );
  }
  return text;
}

function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
): T {
  if (!allowed.includes(value as T)) {
    throw new UsageError(
      `unknown ${name} '${value ?? ""}'; use one of ${allowed.join(", ")}`,
    );
  }
  return value as T;
}

/** `area=text` → improvement. */
export function parseImprovement(raw: string): NewImprovement {
  const i = raw.indexOf("=");
  if (i === -1) throw new UsageError("an improvement is written area=text");
  return {
    area: oneOf("area", raw.slice(0, i), AREAS),
    text: boundedText("improvement text", raw.slice(i + 1)),
  };
}

/** Derived from the content, so recording the same thing again adds nothing. */
export function improvementId(
  area: string,
  text: string,
  missedBy = "",
): string {
  return createHash("sha256")
    .update(`${area}\0${text}\0${missedBy}`)
    .digest("hex")
    .slice(0, 10);
}

/**
 * The entry to save: the new outcome over the old one, and every earlier
 * improvement followed by the ones not saved yet.
 */
export function mergeEntry(
  existing: unknown,
  update: {
    outcome?: Outcome;
    reason?: string;
    at: string;
    improvements: NewImprovement[];
  },
): TriageEntry {
  const before = isObject(existing) ? existing : {};
  const saved = before.improvements ?? [];
  if (!Array.isArray(saved)) {
    throw new StoreError(
      "the saved improvements are not a list; left unchanged",
    );
  }
  const merged = [...(saved as Improvement[])];
  const known = new Set(merged.map((i) => i?.id));
  let added = 0;
  for (const n of update.improvements) {
    const id = improvementId(n.area, n.text, n.missedBy);
    if (known.has(id)) continue;
    known.add(id);
    merged.push({ id, ...n, at: update.at });
    added += 1;
  }
  if (added > 0 && merged.length > MAX_IMPROVEMENTS) {
    throw new UsageError(
      `a task holds at most ${MAX_IMPROVEMENTS} improvements; this would make ${merged.length}`,
    );
  }
  return {
    ...before,
    ...(update.outcome
      ? { outcome: update.outcome, reason: update.reason, at: update.at }
      : {}),
    improvements: merged,
  };
}

/** Why a task is no longer as the caller saw it, or null. */
export function movedOn(task: TaskRow, expected: string): string | null {
  if (task.status !== expected) {
    return `status is ${task.status}, expected ${expected}`;
  }
  const waiting = expected === "pending" || expected === "blocked";
  return waiting && isStarted(task) ? "it has been started" : null;
}

function isStarted(t: TaskRow): boolean {
  return Boolean(t.claimedBy || t.startedAt || t.pr != null || t.prUrl);
}

export type Waiting = "review" | "plan" | "hitl";

function waitingOn(t: TaskRow): Waiting | null {
  if (t.status !== "pending" && t.status !== "blocked") return null;
  if (t.status === "blocked") {
    if (t.blockedReason?.startsWith("needs-review:")) return "review";
    if (t.blockedReason?.startsWith("needs-plan:")) return "plan";
  }
  if (!t.hitl) return null;
  if (t.blockedBy?.some((b) => b.type === "dependency")) return null;
  return "hitl";
}

export interface Item {
  id: string;
  patrol: string;
  waiting: Waiting;
  status: string;
  repo: string | null;
  title: string;
  /** "owned": a person owns it and the requester is not known. */
  owner: "mine" | "unowned" | "other" | "owned";
  outcome?: string;
  createdAt: string;
  /** Why the item is listed ahead of older ones. */
  early?: string;
}

const EARLY = {
  inUse: "the agent still uses a leaked key",
  notKnown: "real debt, and not known whether the agent still uses the key",
} as const;
/** List order of the groups; items without a reason come last. */
const RANK: string[] = [EARLY.inUse, EARLY.notKnown];
const rankOf = (i: Item) => (i.early ? RANK.indexOf(i.early) : RANK.length);

/** Why a leak task goes first, judged from its stored evidence as the patrol does. */
function earlyReason(metadata: unknown): string | undefined {
  const leak = isObject(metadata) ? metadata.leakPatrol : undefined;
  if (!isObject(leak)) return undefined;
  const isRule = typeof leak.rule === "string";
  const stored = isRule ? (Array.isArray(leak.keys) ? leak.keys : []) : [leak];
  const keys = stored.map((k) => ({
    facts: parseFacts(isObject(k) ? k.facts : undefined),
  }));
  if (keys.some((k) => k.facts?.inUse === "yes")) return EARLY.inUse;
  if (!keys.some((k) => k.facts?.inUse === "not known")) return undefined;
  const { verdict } = isRule
    ? ruleVerdict(
        keys,
        Number.isInteger(leak.keyCount)
          ? (leak.keyCount as number)
          : keys.length,
      )
    : verdictOf(keys[0]?.facts, { own: false });
  return verdict === "real debt" ? EARLY.notKnown : undefined;
}

export interface SelectOptions {
  patrols: ReadonlySet<string>;
  includeHeld?: boolean;
  includeOthers?: boolean;
  /** Ids of the requester's tasks; absent when the requester is not known. */
  mineIds?: ReadonlySet<string>;
}

/** The waiting items among `rows`: leaked keys still usable first, then by age. */
export function selectItems(rows: TaskRow[], o: SelectOptions): Item[] {
  const items: Item[] = [];
  for (const t of rows) {
    const patrol = t.originRef ?? "";
    const waiting = waitingOn(t);
    if (!waiting || !o.patrols.has(patrol) || isStarted(t)) continue;
    const outcome = entryOf(t.metadata).outcome;
    if (outcome === "held" && !o.includeHeld) continue;
    let owner: Item["owner"] = "unowned";
    if (o.mineIds?.has(t.id)) owner = "mine";
    else if (t.ownerType === "user") owner = o.mineIds ? "other" : "owned";
    if (owner === "other" && !o.includeOthers) continue;
    const early =
      patrol === "leak-patrol" ? earlyReason(t.metadata) : undefined;
    items.push({
      id: t.id,
      patrol,
      waiting,
      status: t.status,
      repo: t.repo ?? null,
      title: t.title ?? "",
      owner,
      ...(typeof outcome === "string" ? { outcome } : {}),
      createdAt: t.createdAt ?? "",
      ...(early ? { early } : {}),
    });
  }
  return items.sort(
    (a, b) =>
      rankOf(a) - rankOf(b) ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
}

export function countByPatrol(items: Item[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.patrol] = (counts[i.patrol] ?? 0) + 1;
  return counts;
}

export interface OpenImprovement extends Improvement {
  ref: string;
  taskId: string;
  title: string;
  repo: string | null;
  patrol: string | null;
}

/** Improvements and misses neither planned nor dropped, oldest first. */
export function unplanned(rows: TaskRow[]): OpenImprovement[] {
  return rows
    .flatMap((t) =>
      improvementsOf(entryOf(t.metadata))
        .filter((i) => !i.planned && !i.dropped)
        .map((i) => ({
          ...i,
          ref: `${t.id}#${i.id}`,
          taskId: t.id,
          title: t.title ?? "",
          repo: t.repo ?? null,
          patrol: t.originRef ?? null,
        })),
    )
    .sort(
      (a, b) =>
        String(a.at).localeCompare(String(b.at)) || a.ref.localeCompare(b.ref),
    );
}

// ─── Task-store I/O ───────────────────────────────────────────────────────────

async function request(
  o: StoreOpts,
  method: "GET" | "PATCH",
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  // Errors name the method, path and status only: never the token or a body.
  const what = `${method} ${path.split("?")[0]}`;
  let res: Response;
  try {
    res = await (o.fetchFn ?? fetch)(`${o.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${o.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new StoreError(`${what} failed: no response`);
  }
  if (!res.ok) {
    throw new StoreError(`${what} failed: HTTP ${res.status}`, res.status);
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    throw new StoreError(`${what} failed: unreadable response`);
  }
}

interface Read<T> {
  rows: T[];
  /** Set when some rows may be missing. */
  incomplete: string | null;
  ownerLookup?: unknown;
}

/** Every page of a list endpoint; a failure keeps what was read and says why. */
async function readPages<T>(
  o: StoreOpts,
  path: string,
  key: "tasks" | "findings",
  params: Record<string, string>,
): Promise<Read<T>> {
  const out: Read<T> = { rows: [], incomplete: null };
  const seen = new Set<string>();
  let cursor: string | null = null;
  try {
    do {
      const qs = new URLSearchParams(params);
      if (cursor) qs.set("cursor", cursor);
      const body = await request(o, "GET", `${path}?${qs}`);
      const rows = body[key];
      const next: unknown = body.nextCursor;
      if (!Array.isArray(rows) || (next !== null && typeof next !== "string")) {
        throw new StoreError(`GET ${path} returned an unexpected shape`);
      }
      out.rows.push(...(rows as T[]));
      out.ownerLookup = body.ownerLookup;
      if (body.scopeDegraded === true) {
        out.incomplete = "the token's repo scope could not be resolved";
      }
      if (next !== null && seen.has(next)) {
        throw new StoreError(`GET ${path} repeated a page cursor`);
      }
      cursor = next;
      if (next !== null) seen.add(next);
    } while (cursor !== null);
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    out.incomplete = e.message;
  }
  return out;
}

const taskPath = (id: string) => `/tasks/${encodeURIComponent(id)}`;

async function getTask(o: StoreOpts, id: string): Promise<TaskRow> {
  return (await request(o, "GET", taskPath(id))) as unknown as TaskRow;
}

/** Writes the one key this script owns; the store merges it into the rest. */
async function saveEntry(
  o: StoreOpts,
  id: string,
  entry: TriageEntry,
): Promise<void> {
  await request(o, "PATCH", taskPath(id), {
    metadata: { systemCronTriage: entry },
  });
}

interface Patrols {
  patrols: Set<string>;
  /** Set when the custom crons could not be read for a reason other than 404. */
  incomplete: string | null;
  /** True when GET /system-crons answered 404: custom crons are not checked. */
  unchecked: boolean;
}

const FIXED_PATROLS = [...BUILT_IN_PATROLS, ...AGENT_PATROLS];
const NOT_REACHED = "custom crons could not be checked";

/** Built-in and agent crons plus the custom ones the token can see. */
async function readPatrols(o: StoreOpts, account?: string): Promise<Patrols> {
  const patrols = new Set<string>(FIXED_PATROLS);
  const qs = account
    ? `?${new URLSearchParams({ accountId: account }).toString()}`
    : "";
  try {
    const body = await request(o, "GET", `/system-crons${qs}`);
    if (!Array.isArray(body.systemCrons)) {
      throw new StoreError("GET /system-crons returned an unexpected shape");
    }
    for (const c of body.systemCrons as Array<{ id: string }>)
      patrols.add(c.id);
    return { patrols, incomplete: null, unchecked: false };
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    // Only this route's 404 means "not reachable here"; the rest is a failure.
    if (e.status === 404) return { patrols, incomplete: null, unchecked: true };
    return { patrols, incomplete: e.message, unchecked: false };
  }
}

/** Refuses a patrol the list does not have; says so when custom crons went unchecked. */
function refusePatrol(patrol: string, known: Patrols): never {
  const note = known.unchecked ? `; ${NOT_REACHED}` : "";
  throw new UsageError(
    `unknown patrol '${patrol}'; use one of ${[...known.patrols].join(", ")}${note}`,
  );
}

async function requirePatrol(o: StoreOpts, patrol: string): Promise<void> {
  if ((FIXED_PATROLS as string[]).includes(patrol)) return;
  const known = await readPatrols(o);
  if (known.patrols.has(patrol)) return;
  if (known.incomplete) {
    throw new StoreError(`${known.incomplete}; ${NOT_REACHED}`);
  }
  refusePatrol(patrol, known);
}

// ─── Commands ─────────────────────────────────────────────────────────────────

const LIST_FIELDS = [
  "accountId",
  "status",
  "title",
  "repo",
  "originRef",
  "blockedReason",
  "hitl",
  "blockedBy",
  "claimedBy",
  "startedAt",
  "pr",
  "prUrl",
  "createdAt",
  "ownerType",
  "metadata",
].join(",");

interface Flags {
  account?: string;
  patrol?: string;
  repo?: string;
  me?: string;
  "include-others"?: boolean;
  "include-held"?: boolean;
  "page-size"?: string;
  full?: boolean;
  "expect-status"?: string;
  outcome?: string;
  reason?: string;
  improvement?: string[];
  text?: string;
  area?: string;
  session?: string;
  spec?: string;
  dropped?: string;
  json?: boolean;
}

interface Result {
  code: number;
  data: unknown;
  lines: string[];
}

const INCOMPLETE = (why: string) =>
  `INCOMPLETE: ${why}. This is not the full list.`;

function pageSize(flags: Flags): string {
  const n = Number(flags["page-size"] ?? DEFAULT_PAGE_SIZE);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE) {
    throw new UsageError(`--page-size must be 1 to ${MAX_PAGE_SIZE}`);
  }
  return String(n);
}

/** The server ignores accountId for agent tokens, so filter here too. */
function inAccount(rows: TaskRow[], account?: string): TaskRow[] {
  return account ? rows.filter((r) => r.accountId === account) : rows;
}

const short = (s: string, n = 80) => {
  const line = s.replace(/\s+/g, " ");
  return line.length > n ? `${line.slice(0, n - 1)}…` : line;
};

async function list(o: StoreOpts, flags: Flags): Promise<Result> {
  const limit = pageSize(flags);
  const { account, patrol, repo, me } = flags;
  const known = await readPatrols(o, account);
  if (patrol && !known.incomplete && !known.patrols.has(patrol)) {
    refusePatrol(patrol, known);
  }
  const params: Record<string, string> = {
    originKind: "cron",
    status: "pending,blocked",
    limit,
    ...(patrol ? { originRef: patrol } : {}),
    ...(repo ? { repo } : {}),
    ...(account ? { accountId: account } : {}),
  };
  const read = await readPages<TaskRow>(o, "/tasks", "tasks", {
    ...params,
    fields: LIST_FIELDS,
  });
  const incomplete = read.incomplete ?? known.incomplete;
  const warnings: string[] = [];
  if (known.unchecked) {
    warnings.push(
      "custom crons were not checked (GET /system-crons answered 404); their items may be missing",
    );
  }
  let mineIds: Set<string> | undefined;
  if (me) {
    // Sessions store a principal id, not an email: let the store resolve it.
    const mine = await readPages<TaskRow>(o, "/tasks", "tasks", {
      ...params,
      owner: me,
      fields: "status",
    });
    if (mine.incomplete || mine.ownerLookup !== "ok") {
      warnings.push(
        "could not tell which items are the requester's; none are hidden",
      );
    } else {
      mineIds = new Set(mine.rows.map((t) => t.id));
    }
  }
  const items = selectItems(inAccount(read.rows, account), {
    patrols: known.patrols,
    includeHeld: flags["include-held"],
    includeOthers: flags["include-others"],
    mineIds,
  });
  const counts = countByPatrol(items);
  return {
    code: incomplete ? 1 : 0,
    data: { incomplete, warnings, items, counts },
    lines: [
      ...(incomplete ? [INCOMPLETE(incomplete)] : []),
      ...warnings.map((w) => `warning: ${w}`),
      ...items.map((i) =>
        [
          i.id,
          `[${i.patrol}]`,
          i.waiting,
          i.status,
          i.owner,
          i.repo ?? "-",
          ...(i.outcome ? [`(${i.outcome})`] : []),
          short(i.title),
          ...(i.early ? [`early: ${i.early}`] : []),
        ].join("  "),
      ),
      `${items.length} waiting`,
      ...Object.entries(counts).map(([p, n]) => `${p}: ${n}`),
    ],
  };
}

async function show(o: StoreOpts, id: string, flags: Flags): Promise<Result> {
  const task = await getTask(o, id);
  const patrol = task.originRef ?? null;
  let findings: Array<Record<string, unknown>> = [];
  let findingsError: string | null = null;
  if (patrol && task.repo) {
    const read = await readPages<Record<string, unknown>>(
      o,
      "/patrol-findings",
      "findings",
      { cronId: patrol, repo: task.repo, limit: DEFAULT_PAGE_SIZE.toString() },
    );
    findings = read.rows.filter((f) => f.taskId === id);
    findingsError = read.incomplete;
  }
  const cap = (value: unknown): unknown => {
    if (flags.full || value == null) return value;
    const s = typeof value === "string" ? value : JSON.stringify(value);
    return s.length <= SHOW_CAP
      ? value
      : `${s.slice(0, SHOW_CAP)}… [${s.length} characters; --full shows all]`;
  };
  const data = {
    patrol,
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      repo: task.repo,
      hitl: task.hitl,
      blockedReason: task.blockedReason,
      createdAt: task.createdAt,
      description: cap(task.description),
      metadata: cap(task.metadata),
    },
    findings: findings.map((f) => ({
      ...f,
      history: cap(f.history),
      detail: cap(f.detail),
    })),
    findingsError,
  };
  const t = data.task;
  const text = (v: unknown) =>
    typeof v === "string" ? v : JSON.stringify(v ?? null);
  return {
    code: 0,
    data,
    lines: [
      `${t.id}  ${t.status}  ${t.repo ?? "-"}`,
      `title: ${t.title}`,
      `patrol: ${patrol ?? "none"}`,
      ...(t.blockedReason ? [`blocked: ${t.blockedReason}`] : []),
      "description:",
      text(t.description),
      `metadata: ${text(t.metadata)}`,
      findingsError
        ? `findings: could not read all (${findingsError})`
        : `findings: ${data.findings.length}`,
      ...data.findings.map((f) => JSON.stringify(f)),
    ],
  };
}

async function record(
  o: StoreOpts,
  id: string,
  flags: Flags,
  clock: Clock,
): Promise<Result> {
  const outcome = oneOf("outcome", flags.outcome, OUTCOMES);
  const reason = boundedText("--reason", flags.reason);
  const expected = boundedText("--expect-status", flags["expect-status"]);
  const improvements = (flags.improvement ?? []).map(parseImprovement);
  const task = await getTask(o, id);
  const why = movedOn(task, expected);
  if (why) {
    throw new MovedOnError(`${id} has moved on: ${why}; nothing recorded`);
  }
  const entry = mergeEntry(entryOf(task.metadata), {
    outcome,
    reason,
    at: clock.now().toISOString(),
    improvements,
  });
  await saveEntry(o, id, entry);
  return {
    code: 0,
    data: { taskId: id, systemCronTriage: entry },
    lines: [
      `recorded ${id}: ${outcome} (${entry.improvements?.length ?? 0} improvements saved)`,
    ],
  };
}

async function missed(
  o: StoreOpts,
  id: string,
  flags: Flags,
  clock: Clock,
): Promise<Result> {
  const patrol = boundedText("--patrol", flags.patrol);
  const text = boundedText("--text", flags.text);
  const area = oneOf("area", flags.area ?? "detection", AREAS);
  await requirePatrol(o, patrol);
  const task = await getTask(o, id);
  const entry = mergeEntry(entryOf(task.metadata), {
    at: clock.now().toISOString(),
    improvements: [{ area, text, missedBy: patrol }],
  });
  await saveEntry(o, id, entry);
  const ref = `${id}#${improvementId(area, text, patrol)}`;
  return {
    code: 0,
    data: { taskId: id, ref },
    lines: [`marked ${ref} as missed by ${patrol}`],
  };
}

async function improvements(o: StoreOpts, flags: Flags): Promise<Result> {
  const { account, repo } = flags;
  // No status or origin filter: any task can carry a miss.
  const read = await readPages<TaskRow>(o, "/tasks", "tasks", {
    fields: "accountId,title,repo,originRef,metadata",
    limit: pageSize(flags),
    ...(account ? { accountId: account } : {}),
    ...(repo ? { repo } : {}),
  });
  const items = unplanned(inAccount(read.rows, account));
  const { incomplete } = read;
  return {
    code: incomplete ? 1 : 0,
    data: { incomplete, items },
    lines: [
      ...(incomplete ? [INCOMPLETE(incomplete)] : []),
      ...items.map((i) =>
        [
          i.ref,
          i.area,
          i.missedBy ? `missed by ${i.missedBy}` : (i.patrol ?? "-"),
          i.repo ?? "-",
          short(i.text, MAX_TEXT),
        ].join("  "),
      ),
      `${items.length} not planned`,
    ],
  };
}

async function planned(
  o: StoreOpts,
  refs: string[],
  flags: Flags,
  clock: Clock,
): Promise<Result> {
  const at = clock.now().toISOString();
  const planning = flags.session !== undefined || flags.spec !== undefined;
  if (planning === (flags.dropped !== undefined)) {
    throw new UsageError("give --session and --spec, or --dropped");
  }
  const mark: Pick<Improvement, "planned" | "dropped"> = planning
    ? {
        planned: {
          session: boundedText("--session", flags.session),
          spec: boundedText("--spec", flags.spec),
          at,
        },
      }
    : { dropped: { reason: boundedText("--dropped", flags.dropped), at } };

  const byTask = new Map<string, Set<string>>();
  for (const ref of refs) {
    const i = ref.lastIndexOf("#");
    if (i < 1) throw new UsageError(`'${ref}' is not TASK_ID#IMPROVEMENT_ID`);
    const ids = byTask.get(ref.slice(0, i)) ?? new Set<string>();
    byTask.set(ref.slice(0, i), ids.add(ref.slice(i + 1)));
  }
  if (byTask.size === 0) throw new UsageError("name at least one improvement");

  // Check every ref before writing any.
  const writes: Array<{ taskId: string; entry: TriageEntry }> = [];
  const marked: string[] = [];
  const alreadyResolved: string[] = [];
  for (const [taskId, ids] of byTask) {
    const entry = entryOf((await getTask(o, taskId)).metadata);
    const saved = improvementsOf(entry);
    for (const id of ids) {
      const found = saved.find((i) => i.id === id);
      if (!found) throw new UsageError(`no improvement ${taskId}#${id}`);
      const done = found.planned || found.dropped;
      (done ? alreadyResolved : marked).push(`${taskId}#${id}`);
    }
    const next = saved.map((i) =>
      ids.has(i.id) && !i.planned && !i.dropped ? { ...i, ...mark } : i,
    );
    writes.push({ taskId, entry: { ...entry, improvements: next } });
  }
  for (const w of writes) await saveEntry(o, w.taskId, w.entry);
  const verb = planning ? "planned" : "dropped";
  return {
    code: 0,
    data: { [verb]: marked, alreadyResolved },
    lines: [
      ...marked.map((r) => `${verb} ${r}`),
      ...alreadyResolved.map((r) => `already resolved, unchanged: ${r}`),
    ],
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE = `Usage: bun system-cron-triage.ts <command> [--json]
  list [--account ID] [--patrol ID] [--repo org/repo] [--me EMAIL] [--include-others] [--include-held] [--page-size N]
  show TASK_ID [--full]
  record TASK_ID --expect-status S --outcome ${OUTCOMES.join("|")} --reason TEXT [--improvement area=text ...]
  missed TASK_ID --patrol ID --text TEXT [--area A]
  improvements [--account ID] [--repo org/repo] [--page-size N]
  planned TASK_ID#IMPROVEMENT_ID... (--session S --spec SPEC | --dropped REASON)
Areas: ${AREAS.join(", ")}`;

const str = { type: "string" } as const;
const bool = { type: "boolean" } as const;

const COMMANDS = {
  list: {
    ids: 0,
    options: {
      account: str,
      patrol: str,
      repo: str,
      me: str,
      "include-others": bool,
      "include-held": bool,
      "page-size": str,
    },
    run: (o: StoreOpts, _: string[], f: Flags) => list(o, f),
  },
  show: {
    ids: 1,
    options: { full: bool },
    run: (o: StoreOpts, ids: string[], f: Flags) => show(o, ids[0] ?? "", f),
  },
  record: {
    ids: 1,
    options: {
      "expect-status": str,
      outcome: str,
      reason: str,
      improvement: { type: "string", multiple: true },
    },
    run: (o: StoreOpts, ids: string[], f: Flags, c: Clock) =>
      record(o, ids[0] ?? "", f, c),
  },
  missed: {
    ids: 1,
    options: { patrol: str, text: str, area: str },
    run: (o: StoreOpts, ids: string[], f: Flags, c: Clock) =>
      missed(o, ids[0] ?? "", f, c),
  },
  improvements: {
    ids: 0,
    options: { account: str, repo: str, "page-size": str },
    run: (o: StoreOpts, _: string[], f: Flags) => improvements(o, f),
  },
  planned: {
    ids: null,
    options: { session: str, spec: str, dropped: str },
    run: (o: StoreOpts, ids: string[], f: Flags, c: Clock) =>
      planned(o, ids, f, c),
  },
} as const;

export interface CliDeps {
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  clock?: Clock;
  fetchFn?: StoreOpts["fetchFn"];
}

/** Runs one command and returns its exit code. */
export async function main(
  args: string[],
  {
    env = process.env,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
    clock = SystemClock(),
    fetchFn,
  }: CliDeps = {},
): Promise<number> {
  const [name = "", ...rest] = args;
  const err = (m: string) => stderr(`system-cron-triage: ${m}\n`);
  if (!Object.hasOwn(COMMANDS, name)) {
    stderr(`${USAGE}\n`);
    return 2;
  }
  const command = COMMANDS[name as keyof typeof COMMANDS];
  let flags: Flags;
  let ids: string[];
  try {
    const parsed = parseArgs({
      args: rest,
      options: { ...command.options, json: bool },
      allowPositionals: true,
    });
    flags = parsed.values as Flags;
    ids = parsed.positionals;
    if (command.ids !== null && ids.length !== command.ids) {
      throw new Error(`${name} takes ${command.ids} task id(s)`);
    }
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    stderr(`${USAGE}\n`);
    return 2;
  }
  const baseUrl = env.SHIPWRIGHT_TASK_STORE_URL;
  const token = env.SHIPWRIGHT_TASK_STORE_TOKEN;
  if (!baseUrl || !token) {
    err(
      "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN are required",
    );
    return 1;
  }
  try {
    const result = await command.run(
      { baseUrl: baseUrl.replace(/\/+$/, ""), token, fetchFn },
      ids,
      flags,
      clock,
    );
    stdout(
      `${flags.json ? JSON.stringify(result.data, null, 2) : result.lines.join("\n")}\n`,
    );
    return result.code;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    if (e instanceof UsageError) return 2;
    return e instanceof MovedOnError ? 3 : 1;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => {
    // exitCode, not exit(): a large piped --json output must finish flushing.
    process.exitCode = code;
  });
}
