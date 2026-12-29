#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/leak-scan/patrol.ts
 *
 * Leak-patrol runner. Builds the secret map from process.env (limited to the
 * agent's `secretKeys`), scans Claude Code transcripts since the last run, and
 * files ONE HITL task per leaked env var, plus one per gitleaks rule that is
 * updated while it stays open. Agent-scoped: tasks carry no repo and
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

/**
 * Gitleaks rules this sweep does not file: `generic-api-key` matches most
 * transcripts. Its matches are only counted.
 */
export const IGNORED_RULES = new Set(["generic-api-key"]);

/** Most sessions or locations a task lists, so its size stays bounded. */
export const MAX_EXAMPLES = 20;

export interface LeakMetadata {
  agentId: string;
  /** Set for env-var leaks; absent for gitleaks rule findings. */
  envVar?: string;
  /** Gitleaks rule id; set only for gitleaks sweep findings. */
  rule?: string;
  /** Unique file:line matches in total; gitleaks rule tasks only. */
  locationCount?: number;
  /** At most MAX_EXAMPLES of them, newest first. */
  locations?: { file: string; line: number }[];
  firstSeen: string;
  /** Run that last added to the totals; gitleaks rule tasks only. */
  lastSeen?: string;
  sessionCount?: number;
  /** At most MAX_EXAMPLES, newest first. */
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
    { first?: string; sessions: Map<string, number> }
  >();
  for (const f of findings) {
    const g = by.get(f.envVar) ?? { sessions: new Map<string, number>() };
    const ms = f.timestamp ? Date.parse(f.timestamp) : Number.NaN;
    if (
      f.timestamp &&
      (g.first === undefined || ms < Date.parse(g.first))
    )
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

function sessionLine(total: number, shown: string[]): string {
  const note = total > shown.length ? `, ${shown.length} most recent shown` : "";
  return `Sessions (${total}${note}): ${shown.join(", ")}`;
}

export function buildTaskPayload(
  group: LeakGroup,
  opts: { agentId: string; cronId: string; now: string },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-${slug(group.envVar)}-${stamp}`;
  const sessions = group.sessions.slice(0, MAX_EXAMPLES);
  const leakPatrol: LeakMetadata = {
    agentId: opts.agentId,
    envVar: group.envVar,
    firstSeen: group.firstSeen,
    sessionCount: group.sessions.length,
    sessions,
  };
  const description = [
    `Env var \`${group.envVar}\` on agent \`${opts.agentId}\` appeared in Claude Code session transcripts.`,
    "",
    `First seen: ${group.firstSeen}`,
    sessionLine(group.sessions.length, sessions),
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
 * written after its lastSeen (a failed run rescans the same lines). `skipped`
 * lists open rules with nothing new.
 */
export function dedupRuleFindings(
  findings: GitleaksFinding[],
  tasks: StoreTask[],
  agentId: string,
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
      toFile.push(...groupByRule(matches));
      continue;
    }
    const known = new Set<string>();
    for (const t of open)
      for (const l of storedLocations(t)) known.add(`${l.file}\0${l.line}`);
    const m = task.metadata?.leakPatrol;
    const seenMs = Date.parse(m?.lastSeen ?? m?.firstSeen ?? "");
    const [group] = groupByRule(
      matches.filter(
        (f) =>
          !known.has(`${f.file}\0${f.line}`) &&
          !(f.timestamp && Date.parse(f.timestamp) <= seenMs),
      ),
    );
    if (group) toUpdate.push({ task, group });
    else skipped.push(rule);
  }
  return { toFile, toUpdate, skipped };
}

/** The bounded metadata and description of a rule task. */
function ruleTaskContent(
  leakPatrol: LeakMetadata & { rule: string },
): { description: string; metadata: { leakPatrol: LeakMetadata } } {
  const { agentId, rule, sessions } = leakPatrol;
  const locations = leakPatrol.locations ?? [];
  const total = leakPatrol.locationCount ?? locations.length;
  const description = [
    `Gitleaks rule \`${rule}\` matched in Claude Code session transcripts on agent \`${agentId}\`.`,
    "",
    `First seen: ${leakPatrol.firstSeen}`,
    `Last seen: ${leakPatrol.lastSeen}`,
    sessionLine(leakPatrol.sessionCount ?? sessions.length, sessions),
    `Locations (${total} in total, ${locations.length} newest examples as file:line):`,
    ...locations.map((l) => `- ${l.file}:${l.line}`),
    "",
    "The matched text is deliberately not recorded here.",
    "",
    "## Human steps",
    "",
    "1. Open the example locations and identify each credential (do not paste it anywhere).",
    `   Only examples are listed: run \`gitleaks dir --redact\` over the transcripts to find every \`${rule}\` match.`,
    "2. Revoke each one at the provider and mint a replacement where it is still needed.",
    "   `rotate-leaked-key` does not apply: this is not a configured agent env var.",
    "3. Mark this task done. A later leak of this type files a new task.",
  ].join("\n");
  return { description, metadata: { leakPatrol } };
}

export function buildRuleTaskPayload(
  group: GitleaksGroup,
  opts: { agentId: string; cronId: string; now: string },
): Record<string, unknown> {
  const stamp = opts.now.replace(/[^0-9]/g, "").slice(0, 14);
  const id = `leak-${slug(opts.agentId)}-gitleaks-${slug(group.rule)}-${stamp}`;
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
    ...ruleTaskContent({
      agentId: opts.agentId,
      rule: group.rule,
      firstSeen: opts.now,
      lastSeen: opts.now,
      sessionCount: group.sessions.length,
      sessions: group.sessions.slice(0, MAX_EXAMPLES),
      locationCount: group.locations.length,
      locations: group.locations.slice(0, MAX_EXAMPLES),
    }),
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
  opts: { agentId: string; now: string },
): Record<string, unknown> {
  const m = task.metadata?.leakPatrol ?? {};
  const locations = storedLocations(task);
  const sessions = Array.isArray(m.sessions) ? m.sessions : [];
  const counted = new Set(sessions);
  const added = group.sessions.filter((s) => !counted.has(s));
  return ruleTaskContent({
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
  });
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
  /** Ids of open rule tasks given new totals. */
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
  let ignored = 0;
  try {
    const sweep = sweepTranscripts(deps.projectsDir, files, deps.runCmd, since);
    if (sweep.skipped)
      log("gitleaks not found on PATH; skipping the gitleaks sweep");
    ({ kept: ruleFindings, ignored } = dropIgnoredRules(sweep.findings));
  } catch (e) {
    log(
      `gitleaks sweep failed; env-var scan continues (${(e as Error).message})`,
    );
  }

  const rules = new Set(ruleFindings.map((f) => f.rule)).size;
  if (groups.length === 0 && rules === 0) {
    return {
      outcome: "no_op",
      metrics: {
        ...zero,
        leaked: 0,
        rules: 0,
        ignored,
        filed: 0,
        updated: 0,
        skipped: 0,
      },
      filed: [],
      updated: [],
      skipped: [],
    };
  }

  const active = await fetchActiveTasks(
    deps.fetchFn,
    storeUrl,
    storeToken,
    agentId,
  );
  const { toFile, skipped } = dedup(groups, active, agentId);
  const {
    toFile: ruleToFile,
    toUpdate,
    skipped: ruleSkipped,
  } = dedupRuleFindings(ruleFindings, active, agentId);
  const payloads = [
    ...toFile.map((g) => buildTaskPayload(g, { agentId, cronId, now })),
    ...ruleToFile.map((g) => buildRuleTaskPayload(g, { agentId, cronId, now })),
  ];
  const updates = toUpdate.map(({ task, group }) => ({
    id: task.id as string,
    body: JSON.stringify(buildRuleTaskUpdate(task, group, { agentId, now })),
  }));
  const body = JSON.stringify(payloads);
  // Every body is checked before the first write.
  for (const v of Object.values(secrets)) {
    if (body.includes(v) || updates.some((u) => u.body.includes(v)))
      throw new Error("refusing to post: payload contains a secret value");
  }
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
      ignored,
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
      projectsDir: arg("--projects") ?? join(homedir(), ".claude", "projects"),
      since: arg("--since"),
      dryRun: argv.includes("--dry-run"),
      cronId: arg("--cron"),
      log: (m) => process.stderr.write(`${m}\n`),
    });
    process.stdout.write(
      `LEAK SCAN: ${result.metrics.leaked} leaked, ${result.metrics.rules} gitleaks rule(s), ${result.filed.length} filed, ${result.updated.length} updated, ${result.skipped.length} skipped, ${result.metrics.ignored} generic match(es) ignored\n`,
    );
  } catch (e) {
    process.stderr.write(`leak-scan failed: ${(e as Error).message}\n`);
    process.exit(1);
  }
}
