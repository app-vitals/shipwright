#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/check-learn-dream.ts
 *
 * Pre-check for the learn-dream cron.
 *
 * The anchor is the end time (`completedAt`) of the agent's newest successful
 * `learn-dream` cron run, read from the agent cron log via the admin API
 * (`GET /agents/{id}/crons`, then `GET /agents/{id}/crons/{cronId}/runs`).
 * Anchoring on the end time (not `startedAt`) keeps that run's own session
 * transcript — written while it ran — from counting as new activity.
 * `startedAt` is only a fallback when `completedAt` is absent or unparsable.
 * - If no anchor can be found (cron missing, no successful run, API error,
 *   missing env) → exit 0 (permissive, always worth running)
 * - If no session transcript is newer than the anchor → exit 1 (nothing new to learn from)
 * - If at least one transcript is newer → exit 0 with a short summary as stdout
 *
 * This is a coarser gate than the other prechecks in this plan — it can only
 * rule out the zero-activity case, not judge whether the activity contains a
 * worthwhile learning. That judgement is left to the learn-dream skill itself.
 *
 * Exit 0 + summary → transcript activity since last run, run the dream job
 * Exit 1 + no output → nothing to do
 *
 * Usage:
 *   bun plugins/shipwright/scripts/check-learn-dream.ts
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveWorkspacePath } from "./check-helpers.ts";

// ─── Types ────────────────────────────────────────────────────────────────────

interface Deps {
  readLastRunAnchor: () => Promise<string | null>;
  listTranscriptMtimes: () => number[] | null;
}

interface RunResult {
  exit: 0 | 1;
  output: string;
}

// ─── Core logic ───────────────────────────────────────────────────────────────

export async function run(deps: Deps): Promise<RunResult> {
  const lastRun = await deps.readLastRunAnchor();

  // First run — no anchor, always worth checking
  if (lastRun === null) {
    return {
      exit: 0,
      output: "No last-run anchor found — running full learn-dream check.",
    };
  }

  const anchorMs = Date.parse(lastRun);

  const mtimes = deps.listTranscriptMtimes();

  // Read failure — unknown state, exit permissively
  if (mtimes === null) {
    return {
      exit: 0,
      output: "Transcript read failed — running permissively.",
    };
  }

  // Anchor unparsable — unknown state, exit permissively
  if (Number.isNaN(anchorMs)) {
    return {
      exit: 0,
      output: "Anchor unparsable — running permissively.",
    };
  }

  const newerCount = mtimes.filter((mtime) => mtime > anchorMs).length;

  // No transcript activity since last run — nothing to do
  if (newerCount === 0) {
    return { exit: 1, output: "" };
  }

  return {
    exit: 0,
    output: `${newerCount} transcript file(s) newer than last run — running learn-dream check.`,
  };
}

// ─── Production deps ──────────────────────────────────────────────────────────

/**
 * Derive the Claude Code project directory name for a workspace path, the
 * same way Claude Code itself does: the absolute path with `/` and `.`
 * replaced by `-` (e.g. `/data/agent-home/workspace` →
 * `-data-agent-home-workspace`; `/home/user/my.workspace` →
 * `-home-user-my-workspace`).
 */
export function sanitizeWorkspacePathForClaudeProjects(
  workspacePath: string,
): string {
  return workspacePath.replace(/[/.]/g, "-");
}

const LEARN_DREAM_CRON_NAME = "learn-dream";
const RUNS_LIMIT = 20;

/**
 * Return the end time of the agent's newest successful learn-dream cron run,
 * or null when it cannot be determined (missing env, cron absent, no completed
 * run, non-2xx, network/JSON error). Never throws.
 *
 * The end time is `completedAt`; `startedAt` is the fallback only when
 * `completedAt` is absent or unparsable. Anchoring on `startedAt` alone would
 * let the run's own transcript (mtime > startedAt) always count as new.
 *
 * A run is successful when `outcome === "completed"` and it was not skipped.
 */
export async function fetchLastRunAnchor(
  deps: {
    fetchFn?: typeof fetch;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<string | null> {
  const fetchFn = deps.fetchFn ?? fetch;
  const env = deps.env ?? process.env;
  const apiUrl = (env.SHIPWRIGHT_API_URL ?? "").trim().replace(/\/$/, "");
  const agentId = (env.SHIPWRIGHT_AGENT_ID ?? "").trim();
  const apiKey = (env.SHIPWRIGHT_AGENT_API_KEY ?? "").trim();
  if (!apiUrl || !agentId || !apiKey) return null;

  const init = { headers: { Authorization: `Bearer ${apiKey}` } };
  const base = `${apiUrl}/agents/${encodeURIComponent(agentId)}/crons`;
  try {
    const cronsRes = await fetchFn(base, init);
    if (!cronsRes.ok) return null;
    const cronsBody = (await cronsRes.json()) as unknown;
    const crons = Array.isArray(cronsBody)
      ? cronsBody
      : ((cronsBody as { crons?: unknown } | null)?.crons ?? []);
    if (!Array.isArray(crons)) return null;
    const cron = crons.find(
      (c: { name?: unknown; id?: unknown }) =>
        c?.name === LEARN_DREAM_CRON_NAME && typeof c.id === "string",
    ) as { id: string } | undefined;
    if (!cron) return null;

    const runsRes = await fetchFn(
      `${base}/${encodeURIComponent(cron.id)}/runs?limit=${RUNS_LIMIT}`,
      init,
    );
    if (!runsRes.ok) return null;
    const runsBody = (await runsRes.json()) as { items?: unknown } | null;
    const items = Array.isArray(runsBody?.items) ? runsBody.items : [];
    const anchors = (
      items as { outcome?: unknown; skipped?: unknown; startedAt?: unknown; completedAt?: unknown }[]
    )
      .filter((r) => r?.outcome === "completed" && r.skipped !== true)
      .map((r) => {
        const completed =
          typeof r.completedAt === "string" &&
          !Number.isNaN(Date.parse(r.completedAt))
            ? r.completedAt
            : null;
        return (
          completed ?? (typeof r.startedAt === "string" ? r.startedAt : null)
        );
      })
      .filter((a): a is string => a !== null);
    if (anchors.length === 0) return null;
    // Don't rely on server ordering: pick the newest parsable anchor.
    let best: { anchor: string; ms: number } | null = null;
    for (const anchor of anchors) {
      const ms = Date.parse(anchor);
      if (!Number.isNaN(ms) && (best === null || ms > best.ms)) {
        best = { anchor, ms };
      }
    }
    return best?.anchor ?? anchors[0] ?? null;
  } catch {
    return null;
  }
}

function buildProductionDeps(): Deps {
  return {
    readLastRunAnchor: () => fetchLastRunAnchor(),

    listTranscriptMtimes: (): number[] | null => {
      try {
        const workspacePath = resolveWorkspacePath();
        const projectDirName =
          sanitizeWorkspacePathForClaudeProjects(workspacePath);
        const projectDir = join(
          homedir(),
          ".claude",
          "projects",
          projectDirName,
        );
        if (!existsSync(projectDir)) return null;
        const entries = readdirSync(projectDir);
        const jsonlFiles = entries.filter((entry) => entry.endsWith(".jsonl"));
        return jsonlFiles.map(
          (file) => statSync(join(projectDir, file)).mtimeMs,
        );
      } catch {
        return null;
      }
    },
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const deps = buildProductionDeps();
  const result = await run(deps);
  if (result.exit === 0) {
    process.stdout.write(`${result.output}\n`);
  }
  process.exit(result.exit);
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`error: ${String(e)}\n`);
    process.exit(2);
  });
}
