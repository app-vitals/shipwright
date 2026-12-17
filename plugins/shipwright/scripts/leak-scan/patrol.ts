#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/leak-scan/patrol.ts
 *
 * Leak-patrol runner. Builds the secret map from process.env (limited to the
 * agent's `secretKeys`), scans Claude Code transcripts since the last run, and
 * files ONE HITL task per leaked env var. Agent-scoped: tasks carry no repo and
 * are assigned to the agent. Never prints, logs or persists a
 * secret value: findings carry none, and the task payload is checked against
 * the secret map before it is posted.
 *
 * CLI (called by skills/leak-scan/SKILL.md):
 *   bun patrol.ts [--since ISO] [--projects DIR] [--cron NAME] [--dry-run]
 * Prints a one-line summary. Without --since, the window starts at the
 * startedAt of the cron's last completed run (agent cron run log).
 */

import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type GitleaksFinding,
  type GitleaksGroup,
  groupByRule,
  sweepTranscripts,
  type RunCmd,
} from "./gitleaks.ts";
import {
  type Finding,
  isScannableSecret,
  listTranscripts,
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
  "merged",
]);
const ACTIVE_QUERY_STATUSES = ["pending", "in_progress", "blocked"];

export interface LeakMetadata {
  agentId: string;
  /** Set for env-var leaks; absent for gitleaks rule findings. */
  envVar?: string;
  /** Gitleaks rule id; set only for gitleaks sweep findings. */
  rule?: string;
  locations?: { file: string; line: number }[];
  firstSeen: string;
  sessions: string[];
}

export interface LeakGroup {
  envVar: string;
  firstSeen: string;
  sessions: string[];
}

export interface StoreTask {
  id?: string;
  status?: string;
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

/** name -> value for secret keys only; short/low-entropy values are dropped. */
export function buildSecretMap(
  env: Record<string, string | undefined>,
  secretKeys: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of secretKeys) {
    const v = env[key];
    if (typeof v === "string" && isScannableSecret(v)) out[key] = v;
  }
  return out;
}

/** Collapse per-line findings into one group per env var. */
export function groupFindings(
  findings: Finding[],
  fallbackTime: string,
): LeakGroup[] {
  const by = new Map<string, { times: string[]; sessions: Set<string> }>();
  for (const f of findings) {
    const g = by.get(f.envVar) ?? { times: [], sessions: new Set<string>() };
    if (f.timestamp) g.times.push(f.timestamp);
    g.sessions.add(f.sessionId);
    by.set(f.envVar, g);
  }
  return [...by.entries()]
    .map(([envVar, g]) => ({
      envVar,
      firstSeen:
        g.times.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ??
        fallbackTime,
      sessions: [...g.sessions].sort(),
    }))
    .sort((a, b) => a.envVar.localeCompare(b.envVar));
}

export function isActiveLeakTask(
  task: StoreTask,
  agentId: string,
  envVar: string,
): boolean {
  const m = task.metadata?.leakPatrol;
  if (!m || m.rule !== undefined || m.envVar !== envVar || m.agentId !== agentId) return false;
  return !TERMINAL_STATUSES.has(task.status ?? "");
}

/** Skip vars with an active leak task; a closed task does not block a new one. */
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

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function buildTaskPayload(
  group: LeakGroup,
  opts: { agentId: string; cronId: string; now: string },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-${slug(group.envVar)}-${stamp}`;
  const leakPatrol: LeakMetadata = {
    agentId: opts.agentId,
    envVar: group.envVar,
    firstSeen: group.firstSeen,
    sessions: group.sessions,
  };
  const description = [
    `Env var \`${group.envVar}\` on agent \`${opts.agentId}\` appeared in Claude Code session transcripts.`,
    "",
    `First seen: ${group.firstSeen}`,
    `Sessions (${group.sessions.length}): ${group.sessions.join(", ")}`,
    "",
    "Treat the key as compromised. The value is deliberately not recorded here.",
    "",
    "## Human steps",
    "",
    `1. Mint a replacement for \`${group.envVar}\` at the provider and revoke the old key.`,
    `2. Run \`${ROTATE_COMMAND} ${id}\` locally and paste the new value at the no-echo prompt.`,
    "   It updates only that key on the agent and releases this task.",
    "3. Confirm the agent picked up the new value, then mark this task done.",
  ].join("\n");
  return {
    id,
    title: `Rotate leaked key: ${group.envVar} (${opts.agentId})`,
    source: TASK_SOURCE,
    originKind: "cron",
    originRef: opts.cronId,
    repo: null,
    assignee: opts.agentId,
    kind: "dev",
    layer: "Background",
    status: "pending",
    hitl: true,
    description,
    metadata: { leakPatrol },
  };
}

export function isActiveRuleTask(
  task: StoreTask,
  agentId: string,
  rule: string,
): boolean {
  const m = task.metadata?.leakPatrol;
  if (!m || m.rule !== rule || m.agentId !== agentId) return false;
  return !TERMINAL_STATUSES.has(task.status ?? "");
}

/**
 * Dedup gitleaks findings on rule plus location: a finding is dropped only
 * when an active task for its rule already lists its file:line. New locations
 * of an already-active rule still file (as a new task carrying only them), so
 * a second credential matching the same rule is never silently skipped.
 * `skipped` lists rules whose every finding is already covered.
 */
export function dedupRuleFindings(
  findings: GitleaksFinding[],
  tasks: StoreTask[],
  agentId: string,
): { toFile: GitleaksGroup[]; skipped: string[] } {
  const known = new Set<string>();
  for (const t of tasks) {
    const m = t.metadata?.leakPatrol;
    if (typeof m?.rule !== "string" || !isActiveRuleTask(t, agentId, m.rule))
      continue;
    for (const l of Array.isArray(m.locations) ? m.locations : [])
      known.add(`${m.rule}\0${l?.file}\0${l?.line}`);
  }
  const fresh = findings.filter(
    (f) => !known.has(`${f.rule}\0${f.file}\0${f.line}`),
  );
  const toFile = groupByRule(fresh);
  const filedRules = new Set(toFile.map((g) => g.rule));
  const skipped = groupByRule(findings)
    .map((g) => g.rule)
    .filter((r) => !filedRules.has(r));
  return { toFile, skipped };
}

export function buildRuleTaskPayload(
  group: GitleaksGroup,
  opts: { agentId: string; cronId: string; now: string },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-gitleaks-${slug(group.rule)}-${stamp}`;
  // Store every location: dedupRuleFindings matches against this list, so a
  // cap would re-file (or never surface) the locations past it.
  const locations = group.locations;
  const leakPatrol: LeakMetadata = {
    agentId: opts.agentId,
    rule: group.rule,
    firstSeen: opts.now,
    sessions: group.sessions,
    locations,
  };
  const description = [
    `Gitleaks rule \`${group.rule}\` matched in Claude Code session transcripts on agent \`${opts.agentId}\`.`,
    "",
    `Sessions (${group.sessions.length}): ${group.sessions.join(", ")}`,
    "Locations (file:line):",
    ...locations.map((l) => `- ${l.file}:${l.line}`),
    "",
    "The matched text is deliberately not recorded here.",
    "",
    "## Human steps",
    "",
    "1. Open each location and identify the credential (do not paste it anywhere).",
    "2. Revoke it at the provider and mint a replacement where it is still needed.",
    "   `rotate-leaked-key` does not apply: this is not a configured agent env var.",
    "3. Mark this task done.",
  ].join("\n");
  return {
    id,
    title: `Review leaked credential: ${group.rule} (${opts.agentId})`,
    source: TASK_SOURCE,
    originKind: "cron",
    originRef: opts.cronId,
    repo: null,
    assignee: opts.agentId,
    kind: "dev",
    layer: "Background",
    status: "pending",
    hitl: true,
    description,
    metadata: { leakPatrol },
  };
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
  /** Command runner for the gitleaks sweep (tests inject a fake). */
  runCmd?: RunCmd;
}

export interface PatrolResult {
  outcome: "ok" | "no_op" | "failed";
  metrics: Record<string, number>;
  filed: string[];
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

async function fetchActiveTasks(
  fetchFn: typeof fetch,
  base: string,
  token: string,
  agentId: string,
): Promise<StoreTask[]> {
  const out: StoreTask[] = [];
  for (const status of ACTIVE_QUERY_STATUSES) {
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams({
        status,
        assignee: agentId,
        source: TASK_SOURCE,
        limit: "1000",
      });
      if (cursor) q.set("cursor", cursor);
      const data = (await getJson(fetchFn, `${base}/tasks?${q}`, token)) as {
        tasks?: StoreTask[];
        nextCursor?: string | null;
      };
      out.push(...(data.tasks ?? []));
      cursor = typeof data.nextCursor === "string" ? data.nextCursor : null;
    } while (cursor);
  }
  return out;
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
  )) as { secretKeys?: unknown };
  const secretKeys = Array.isArray(envs.secretKeys)
    ? envs.secretKeys.filter((k): k is string => typeof k === "string")
    : [];
  const secrets = buildSecretMap(deps.env, secretKeys);
  const zero = { secrets_scanned: Object.keys(secrets).length };
  const hasSecrets = Object.keys(secrets).length > 0;
  if (!hasSecrets) log("no scannable secret env vars; skipping env-var scan");

  const since =
    deps.since ??
    (await fetchSince(deps.fetchFn, apiUrl, agentId, apiKey, cronId, log));
  const sinceMs = since ? Date.parse(since) : null;
  const files = listTranscripts(deps.projectsDir).filter(
    (f) => sinceMs === null || statSync(f).mtimeMs > sinceMs,
  );
  const findings = hasSecrets
    ? await scanTranscripts(files, secrets, { since })
    : [];
  const groups = groupFindings(findings, now);

  let ruleFindings: GitleaksFinding[] = [];
  let ruleGroups: GitleaksGroup[] = [];
  try {
    const sweep = sweepTranscripts(deps.projectsDir, files, deps.runCmd, since);
    if (sweep.skipped)
      log("gitleaks not found on PATH; skipping the gitleaks sweep");
    ruleFindings = sweep.findings;
    ruleGroups = groupByRule(ruleFindings);
  } catch (e) {
    log(
      `gitleaks sweep failed; env-var scan continues (${(e as Error).message})`,
    );
  }

  const none = {
    outcome: "no_op" as const,
    metrics: { ...zero, leaked: 0, rules: 0, filed: 0, skipped: 0 },
    filed: [] as string[],
    skipped: [] as string[],
  };
  if (groups.length === 0 && ruleGroups.length === 0) return none;

  const active = await fetchActiveTasks(
    deps.fetchFn,
    storeUrl,
    storeToken,
    agentId,
  );
  const { toFile, skipped } = dedup(groups, active, agentId);
  const { toFile: ruleToFile, skipped: ruleSkipped } = dedupRuleFindings(
    ruleFindings,
    active,
    agentId,
  );
  const payloads = [
    ...toFile.map((g) => buildTaskPayload(g, { agentId, cronId, now })),
    ...ruleToFile.map((g) => buildRuleTaskPayload(g, { agentId, cronId, now })),
  ];
  const body = JSON.stringify(payloads);
  for (const v of Object.values(secrets)) {
    if (body.includes(v))
      throw new Error("refusing to post: payload contains a secret value");
  }
  if (payloads.length > 0 && !deps.dryRun) {
    const res = await deps.fetchFn(`${storeUrl}/tasks/bulk`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${storeToken}`,
        "Content-Type": "application/json",
      },
      body,
    });
    if (!res.ok) throw new Error(`POST /tasks/bulk -> ${res.status}`);
  }
  for (const g of skipped)
    log(`Skipping ${g.envVar} — leak task already active`);
  for (const rule of ruleSkipped)
    log(`Skipping gitleaks rule ${rule} — locations already in an active leak task`);
  for (const p of payloads)
    log(`${deps.dryRun ? "Would file" : "Filed"} ${p.id}`);
  return {
    outcome: "ok",
    metrics: {
      ...zero,
      leaked: groups.length,
      rules: ruleGroups.length,
      filed: payloads.length,
      skipped: skipped.length + ruleSkipped.length,
    },
    filed: payloads.map((p) => p.id as string),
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
      projectsDir: arg("--projects") ?? join(homedir(), ".claude", "projects"),
      since: arg("--since"),
      dryRun: argv.includes("--dry-run"),
      cronId: arg("--cron"),
      log: (m) => process.stderr.write(`${m}\n`),
    });
    process.stdout.write(
      `LEAK SCAN: ${result.metrics.leaked} leaked, ${result.metrics.rules} gitleaks rule(s), ${result.filed.length} filed, ${result.skipped.length} skipped\n`,
    );
  } catch (e) {
    process.stderr.write(`leak-scan failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
