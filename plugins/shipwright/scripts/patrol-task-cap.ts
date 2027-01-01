#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/patrol-task-cap.ts
 *
 * Applies a patrol cron's open-task cap (`maxOpenTasks`, per repo) to the tasks
 * a fix skill is about to file. Every fix skill runs it before its bulk POST
 * and posts only what it selects. It reads the task store and never writes it.
 *
 *   bun patrol-task-cap.ts --cron ID --repo org/repo --tasks in.json
 *                          --out selected.json [--account-id ID]
 *
 * --tasks is the candidate task array, in the order the skill prefers. Two
 * optional keys steer selection and are removed from --out:
 *   capSeverity  critical | high | medium | low (most severe is filed first)
 *   capGroup     tasks sharing it are filed together or held together, unless
 *                the group alone is bigger than the cap
 * stdout is the report (filed, held, incomplete, existing, heldCount, summary,
 * error).
 *
 * A task is not selected, whatever the cap says, when it lacks what
 * references/patrol-task-standard.md asks: acceptanceCriteria (non-blank
 * bullets), complexity (1-5), model (haiku|sonnet|opus) and, for a person-bound
 * task, `Recommendation:` (in blockedReason when blocked, else in description
 * when hitl). It is listed in `incomplete` with the field names, takes no slot,
 * and the rest of its capGroup is held with reason `group`. The other tasks are
 * still filed. source "test-fix" is not checked: those are test-readiness
 * roadmap rows rather than findings, and carry no complexity or model.
 * Candidates already in the store are not checked either.
 *
 * Counted as open: every unfinished task this cron filed for the repo, not the
 * cron's scan tasks. A candidate whose id already exists takes no slot. A task
 * is never selected unless each dependency exists or is selected with it.
 * Critical and high security-fix findings are selected whatever the cap says.
 * heldCount counts the tasks held by the cap or a dependency.
 *
 * Fail-safe: when the cap or the open tasks cannot be read there are no free
 * slots (only the urgent findings are selected) and the report carries `error`.
 *
 * Exit 2 on a usage or input error (nothing is written).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isAgentToken } from "./account-id.ts";

/** The task store's default `maxOpenTasks`. */
export const DEFAULT_CAP = 3;

/** The unfinished task statuses. */
export const OPEN_STATUSES = new Set([
  "pending",
  "in_progress",
  "pr_open",
  "approved",
  "blocked",
]);
/** `source` of the scan tasks the system cron itself creates. */
const SCAN_SOURCE = "system-cron";
const SEVERITIES = ["critical", "high", "medium", "low"];
const URGENT_SOURCE = "security-fix";
/** `source` of roadmap rows, which the task standard does not cover. */
const UNCHECKED_SOURCE = "test-fix";
const MODELS = new Set(["haiku", "sonnet", "opus"]);
const URGENT_RANK = SEVERITIES.indexOf("high");

export type CandidateTask = Record<string, unknown> & {
  id: string;
  source?: string;
  dependencies?: string[];
  capSeverity?: string;
  capGroup?: string;
};

/** The task-store fields the count reads. */
export interface StoreTask {
  id: string;
  status: string;
  source?: string | null;
  originKind?: string | null;
  originRef?: string | null;
}

export interface Held {
  id: string;
  /**
   * `cap`: no free slot. `dependency`: a dependency is not filed. `group`: a
   * task of its capGroup is incomplete.
   */
  reason: "cap" | "dependency" | "group";
}

export interface Incomplete {
  id: string;
  /** Field names only, never task text. */
  missing: string[];
}

export interface Selection {
  file: CandidateTask[];
  held: Held[];
  incomplete: Incomplete[];
  /** Candidate ids already in the store. */
  existing: string[];
  /** Free slots left after this selection. */
  free: number;
}

export interface CapReport extends Selection {
  /** null when the cap or the open tasks could not be read. */
  cap: number | null;
  capSource: "cron" | "default" | null;
  open: number | null;
  heldCount: number;
  error?: string;
  summary: string;
}

export interface CapDeps {
  fetchFn: typeof fetch;
  baseUrl: string;
  token: string;
  /** Admin tokens only; an agent token's account is pinned by the server. */
  accountId?: string;
}

// ─── Selection (pure) ─────────────────────────────────────────────────────────

export function countOpenCronTasks(tasks: StoreTask[], cronId: string): number {
  return tasks.filter(
    (t) =>
      t.originKind === "cron" &&
      t.originRef === cronId &&
      t.source !== SCAN_SOURCE &&
      OPEN_STATUSES.has(t.status),
  ).length;
}

function severityRank(t: CandidateTask): number {
  const i = SEVERITIES.indexOf(String(t.capSeverity ?? "").toLowerCase());
  return i === -1 ? SEVERITIES.length : i;
}

const filledText = (v: unknown) => typeof v === "string" && v.trim() !== "";

/** The fields of the patrol task standard the task does not carry. */
function missingFields(t: CandidateTask): string[] {
  if (t.source === UNCHECKED_SOURCE) return [];
  const missing: string[] = [];
  const criteria = t.acceptanceCriteria;
  if (
    !Array.isArray(criteria) ||
    criteria.length === 0 ||
    !criteria.every(filledText)
  )
    missing.push("acceptanceCriteria");
  const score = t.complexity as number;
  if (!Number.isInteger(score) || score < 1 || score > 5)
    missing.push("complexity");
  if (!MODELS.has(t.model as string)) missing.push("model");
  const blocked = t.status === "blocked";
  if (blocked || t.hitl === true) {
    const field = blocked ? "blockedReason" : "description";
    if (!/Recommendation:[ \t]*\S/.test(String(t[field] ?? "")))
      missing.push(`${field} Recommendation:`);
  }
  return missing;
}

interface Unit {
  tasks: CandidateTask[];
  rank: number;
  urgent: boolean;
}

function toUnit(tasks: CandidateTask[]): Unit {
  return {
    tasks,
    rank: Math.min(...tasks.map(severityRank)),
    urgent: tasks.some(
      (t) => t.source === URGENT_SOURCE && severityRank(t) <= URGENT_RANK,
    ),
  };
}

/** Groups in first-appearance order, then urgent first and most severe first. */
function buildUnits(tasks: CandidateTask[], cap: number | null): Unit[] {
  const groups = new Map<string | number, CandidateTask[]>();
  tasks.forEach((t, i) => {
    const key = t.capGroup ?? i;
    const group = groups.get(key);
    if (group) group.push(t);
    else groups.set(key, [t]);
  });
  return [...groups.values()]
    .flatMap((group) => {
      const unit = toUnit(group);
      // A group that can never fit is filed task by task rather than never.
      return cap !== null && !unit.urgent && group.length > cap
        ? group.map((t) => toUnit([t]))
        : [unit];
    })
    .sort((a, b) => Number(b.urgent) - Number(a.urgent) || a.rank - b.rank);
}

/** A dependency edge may carry a status gate: `ID@released`. */
const depId = (edge: string) => edge.split("@")[0];

function depsMet(unit: Unit, filed: Set<string>): boolean {
  const own = new Set(unit.tasks.map((t) => t.id));
  return unit.tasks.every((t) =>
    (t.dependencies ?? []).every((d) => {
      const id = depId(d);
      return filed.has(id) || own.has(id);
    }),
  );
}

export function selectPatrolTasks(
  candidates: CandidateTask[],
  state: {
    /** null = unreadable: no free slots. */
    cap: number | null;
    openCount: number;
    existingIds: Set<string>;
  },
): Selection {
  const existing = candidates
    .filter((t) => state.existingIds.has(t.id))
    .map((t) => t.id);
  const fresh = candidates.filter((t) => !state.existingIds.has(t.id));
  const incomplete = fresh.flatMap((t): Incomplete[] => {
    const missing = missingFields(t);
    return missing.length ? [{ id: t.id, missing }] : [];
  });
  const unfit = new Set(incomplete.map((i) => i.id));
  const unfitGroups = new Set(
    fresh.flatMap((t) =>
      unfit.has(t.id) && t.capGroup != null ? [t.capGroup] : [],
    ),
  );
  const inUnfitGroup = (t: CandidateTask) =>
    t.capGroup != null && unfitGroups.has(t.capGroup);
  const withheld = fresh
    .filter((t) => !unfit.has(t.id) && inUnfitGroup(t))
    .map((t): Held => ({ id: t.id, reason: "group" }));
  const pending = buildUnits(
    fresh.filter((t) => !unfit.has(t.id) && !inUnfitGroup(t)),
    state.cap,
  );
  const filed = new Set(state.existingIds);
  const file: CandidateTask[] = [];
  let free = Math.max(0, (state.cap ?? 0) - state.openCount);
  // Set once a unit does not fit, so nothing less severe jumps ahead of it.
  let full = false;

  const takeNext = (): boolean => {
    for (const [i, unit] of pending.entries()) {
      if (!depsMet(unit, filed)) continue;
      if (!unit.urgent && (full || unit.tasks.length > free)) {
        full = true;
        continue;
      }
      pending.splice(i, 1);
      free = Math.max(0, free - unit.tasks.length);
      for (const t of unit.tasks) {
        const { capSeverity: _s, capGroup: _g, ...task } = t;
        file.push(task as CandidateTask);
        filed.add(t.id);
      }
      return true;
    }
    return false;
  };
  // Restart from the top each time: filing may unblock a more severe unit.
  while (takeNext());

  const held = pending.flatMap((unit): Held[] => {
    const reason = depsMet(unit, filed) ? "cap" : "dependency";
    return unit.tasks.map((t) => ({ id: t.id, reason }));
  });
  return {
    file,
    held: [...withheld, ...held],
    incomplete,
    existing,
    free,
  };
}

// ─── Store reads ──────────────────────────────────────────────────────────────

/** An error whose message is safe to print (no request or header detail). */
export class StoreError extends Error {}

async function getJson(
  deps: CapDeps,
  path: string,
  params: Record<string, string>,
): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({
    ...params,
    ...(deps.accountId ? { accountId: deps.accountId } : {}),
  }).toString();
  try {
    const res = await deps.fetchFn(
      `${deps.baseUrl}${path}${query ? `?${query}` : ""}`,
      {
        headers: { Authorization: `Bearer ${deps.token}` },
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!res.ok) throw new StoreError(`GET ${path} failed: HTTP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  } catch (e) {
    if (e instanceof StoreError) throw e;
    // The caught error is not repeated: it may quote the request.
    throw new StoreError(`GET ${path} failed: no usable response`);
  }
}

export async function readRepoTasks(
  deps: CapDeps,
  repo: string,
): Promise<StoreTask[]> {
  const out: StoreTask[] = [];
  let cursor: string | null = null;
  do {
    const page: Record<string, unknown> = await getJson(deps, "/tasks", {
      repo,
      fields: "status,source,originKind,originRef",
      limit: "1000",
      ...(cursor ? { cursor } : {}),
    });
    if (page.scopeDegraded === true)
      throw new StoreError(
        "GET /tasks returned a degraded agent scope, so the list is incomplete",
      );
    if (!Array.isArray(page.tasks))
      throw new StoreError("GET /tasks returned no task list");
    out.push(...(page.tasks as StoreTask[]));
    cursor = (page.nextCursor as string | null | undefined) ?? null;
  } while (cursor);
  return out;
}

async function readCap(
  deps: CapDeps,
  cronId: string,
): Promise<{ cap: number; capSource: "cron" | "default" }> {
  const body = await getJson(deps, "/system-crons", {});
  if (!Array.isArray(body.systemCrons))
    throw new StoreError("GET /system-crons returned no cron list");
  const rows = (
    body.systemCrons as { id: string; maxOpenTasks?: unknown }[]
  ).filter((c) => c.id === cronId);
  if (rows.length > 1)
    throw new StoreError(
      `several accounts hold cron ${cronId}: set SHIPWRIGHT_ACCOUNT_ID or --account-id`,
    );
  const value = rows[0]?.maxOpenTasks;
  if (value === undefined) return { cap: DEFAULT_CAP, capSource: "default" };
  if (!Number.isInteger(value) || (value as number) < 1)
    throw new StoreError(`cron ${cronId} has an invalid maxOpenTasks`);
  return { cap: value as number, capSource: "cron" };
}

function summarize(
  cronId: string,
  repo: string,
  r: Omit<CapReport, "summary">,
): string {
  const lacking = r.incomplete
    .map((i) => `${i.id} (${i.missing.join(", ")})`)
    .join("; ");
  const grouped = r.held.filter((h) => h.reason === "group").map((h) => h.id);
  const result = [
    `filing ${r.file.length}, held back ${r.heldCount}`,
    ...(lacking ? [`not filed, missing fields: ${lacking}`] : []),
    ...(grouped.length
      ? [`not filed, grouped with those: ${grouped.join(", ")}`]
      : []),
  ].join("; ");
  if (r.cap === null)
    return `Open-task cap for ${cronId} on ${repo} could not be read (${r.error}): no free slots, only critical and high security findings are filed; ${result}.`;
  const source = r.capSource === "default" ? " (default)" : "";
  return `Open-task cap ${r.cap}${source} for ${cronId} on ${repo}: ${r.open} already open; ${result}.`;
}

export async function applyTaskCap(
  input: { cronId: string; repo: string; candidates: CandidateTask[] },
  deps: CapDeps,
): Promise<CapReport> {
  const errors: string[] = [];
  const attempt = async <T>(read: Promise<T>): Promise<T | null> => {
    try {
      return await read;
    } catch (e) {
      errors.push((e as StoreError).message);
      return null;
    }
  };
  const [setting, tasks] = await Promise.all([
    attempt(readCap(deps, input.cronId)),
    attempt(readRepoTasks(deps, input.repo)),
  ]);
  const readable = setting !== null && tasks !== null;
  const cap = readable ? setting.cap : null;
  const open = tasks === null ? null : countOpenCronTasks(tasks, input.cronId);
  const selection = selectPatrolTasks(input.candidates, {
    cap,
    openCount: open ?? 0,
    existingIds: new Set((tasks ?? []).map((t) => t.id)),
  });
  const report: Omit<CapReport, "summary"> = {
    cap,
    capSource: readable ? setting.capSource : null,
    open,
    heldCount: selection.held.filter((h) => h.reason !== "group").length,
    ...selection,
    ...(errors.length ? { error: errors.join("; ") } : {}),
  };
  return { ...report, summary: summarize(input.cronId, input.repo, report) };
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

const USAGE =
  "usage: patrol-task-cap.ts --cron ID --repo org/repo --tasks in.json --out selected.json [--account-id ID]";

export interface CliDeps {
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  readFile: (path: string) => string;
  writeFile: (path: string, text: string) => void;
  out: (msg: string) => void;
  err: (msg: string) => void;
}

function readCandidates(text: string): CandidateTask[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("--tasks is not valid JSON");
  }
  if (!Array.isArray(parsed))
    throw new Error("--tasks must hold a JSON array of tasks");
  const seen = new Set<string>();
  for (const t of parsed as CandidateTask[]) {
    if (typeof t?.id !== "string" || !t.id)
      throw new Error("every task needs a string id");
    if (seen.has(t.id)) throw new Error(`task id listed twice: ${t.id}`);
    seen.add(t.id);
  }
  return parsed as CandidateTask[];
}

/** Returns the exit code. */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        cron: { type: "string" },
        repo: { type: "string" },
        tasks: { type: "string" },
        out: { type: "string" },
        "account-id": { type: "string" },
      },
    });
    const { cron, repo, tasks, out } = values;
    if (!cron || !repo || !tasks || !out)
      throw new Error("--cron, --repo, --tasks and --out are required");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
      throw new Error("--repo must be org/repo");
    const baseUrl = (deps.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
      .trim()
      .replace(/\/$/, "");
    const token = (deps.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
    if (!baseUrl || !token)
      throw new Error(
        "SHIPWRIGHT_TASK_STORE_URL and SHIPWRIGHT_TASK_STORE_TOKEN must be set",
      );
    const accountId = isAgentToken(deps.env)
      ? undefined
      : (values["account-id"] ?? deps.env.SHIPWRIGHT_ACCOUNT_ID)?.trim() ||
        undefined;

    const { file, ...report } = await applyTaskCap(
      {
        cronId: cron,
        repo,
        candidates: readCandidates(deps.readFile(tasks)),
      },
      { fetchFn: deps.fetchFn, baseUrl, token, accountId },
    );
    deps.writeFile(out, `${JSON.stringify(file, null, 2)}\n`);
    deps.out(
      JSON.stringify({ filed: file.map((t) => t.id), ...report }, null, 2),
    );
    return 0;
  } catch (e) {
    deps.err(`error: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(
    await main(process.argv.slice(2), {
      env: process.env,
      fetchFn: fetch,
      readFile: (p) => readFileSync(p, "utf-8"),
      writeFile: (p, text) => writeFileSync(p, text),
      out: (m) => process.stdout.write(`${m}\n`),
      err: (m) => process.stderr.write(`${m}\n`),
    }),
  );
}
