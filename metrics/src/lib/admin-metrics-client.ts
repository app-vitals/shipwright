/**
 * metrics/src/lib/admin-metrics-client.ts
 * Slim read-only HTTP client for the admin token-aggregation endpoints.
 *
 * The metrics TaskStoreProvider reads cron-run aggregates (AgentCronRun) for
 * PR outcomes. The admin server returns already-grouped
 * aggregates; this client just shuttles them. Mirrors accounts-client.ts (Bearer auth, trailing-
 * slash strip, typed error).
 */

import type { components } from "../../../admin/src/coding/admin-types.ts";

// ─── Token aggregate shapes ───────────────────────────────────────────────────

/** A single rolled-up token aggregate. */
export interface TokenAggregate {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  total: number;
}

/** A token aggregate keyed by a grouping value (agent id, cron name, model, …). */
export interface KeyedTokenAggregate extends TokenAggregate {
  key: string;
}

/** A token aggregate keyed by two grouping values. */
export interface DoubleKeyedTokenAggregate extends TokenAggregate {
  key1: string;
  key2: string;
  /**
   * Pipeline phase this row's runs served (dev-task/review/patch/deploy).
   * Populated on byCron/byCronModel rows; null for legacy runs that predate
   * phase tracking (WL-3.4/WL-3.5). Undefined on dimensions that don't group
   * by phase (e.g. byModel).
   */
  phase?: string | null;
}

/** A token aggregate bucketed by day (YYYY-MM-DD). */
export interface DailyTokenAggregate extends TokenAggregate {
  period: string;
}

/** Cron-run-sourced stats: carries per-cron + per-model groupings. */
export interface CronRunTokenStats {
  totals: TokenAggregate;
  byAgent: KeyedTokenAggregate[];
  byCron: DoubleKeyedTokenAggregate[]; // key1=agentId, key2=cronName
  byModel: DoubleKeyedTokenAggregate[]; // key1=agentId, key2=model
  daily: DailyTokenAggregate[];
  byCronModel: DoubleKeyedTokenAggregate[]; // key1=agentId:cronName, key2=model
  byPhase: KeyedTokenAggregate[]; // key=phase; runs with a null phase are excluded
  bySkill?: SkillUsageAggregate[]; // per (kind,name); skipped runs excluded
  baselines?: ContextBaselineAggregate[]; // per (fingerprint,model,phase); skipped included, no-baseline excluded
}

/** Per-skill / per-subagent usage rollup across runs. */
export interface SkillUsageAggregate {
  kind: string;
  name: string;
  runs: number;
  invocations: number;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  avgInvokeContextDelta: number | null;
}

/** First-turn context baseline rollup, ordered by first appearance. */
export interface ContextBaselineAggregate {
  contextFingerprint: string | null;
  baselineModel: string | null;
  phase: string | null;
  runs: number;
  avgContextTokens: number;
  minContextTokens: number;
  maxContextTokens: number;
  avgTurns: number | null;
  avgToolCalls: number | null;
  firstSeen: string;
  lastSeen: string;
}

// ─── Adherence summary shapes (mirrors admin/src/coding/adherence.ts) ─

export interface AdherenceSummaryStep {
  stepNumber: string;
  title: string;
  proofKind: string;
  followed: number;
  skipped: number;
  /** skippedWithReason + skippedNoReason = skipped. */
  skippedWithReason: number;
  skippedNoReason: number;
  /**
   * The split of skippedNoReason: the run gave none, or nothing was recorded.
   * The two sum to it; absent from older admin builds.
   */
  skippedNoReasonGiven?: number;
  skippedNotRecorded?: number;
  /** skippedWithReason by where the reason came from. */
  skippedWithReasonBySource: Record<string, number>;
  unmeasured: number;
}

export interface AdherenceCommandSummary {
  command: string;
  runs: number;
  adherentRuns: number;
  /** Runs not judged because a run's record was lost; absent from older admin builds. */
  notJudgedRuns?: number;
  steps: AdherenceSummaryStep[];
  truncated?: true;
}

export interface AdherenceSummary {
  from: string | null;
  to: string | null;
  accountId: string | null;
  commands: AdherenceCommandSummary[];
  truncated?: true;
}

// ─── Run summary shapes (mirrors admin/src/coding/runs-summary.ts) ───────────

export interface RunsSummaryGroup {
  runs: number;
  costUsd: number;
  tokens: TokenAggregate;
  /** Sum of completedAt - startedAt; runs that never completed add nothing. */
  durationMs: number;
}

export interface RunsSummary {
  from: string | null;
  to: string | null;
  accountId: string | null;
  totals: RunsSummaryGroup;
  byCommand: Array<{ command: string } & RunsSummaryGroup>;
  byAgent: Array<{ agentId: string } & RunsSummaryGroup>;
  byDay: Array<{ day: string } & RunsSummaryGroup>;
  truncated?: true;
}

// ─── Per-run adherence rows (mirrors ItemRunRow in the admin service) ────────

export interface AdherenceRunStep {
  stepNumber: string;
  title: string;
  status: "ran" | "skipped" | "unmeasured";
  /** Skipped steps only: the stored reason, or "not recorded". */
  reason?: string;
  /** Where `reason` came from (e.g. "self-reported"); absent when unattributed. */
  reasonSource?: string;
}

export interface AdherenceRunRow {
  runId: string;
  command: string;
  startedAt: string | null;
  pr: { repo: string | null; number: number } | null;
  state: "counted" | "did nothing" | "exempt";
  steps: AdherenceRunStep[];
  reason?: string;
}

// ─── Adherence trend / compare / skipped / item runs (admin JSON reads) ──────

type AdminSchemas = components["schemas"];

/** GET /agents/all/cron-runs/adherence-trend. */
export type AdherenceTrend = AdminSchemas["AdherenceTrend"];
/** GET /agents/all/cron-runs/adherence-compare. */
export type AdherenceCompare = AdminSchemas["AdherenceCompare"];
/** GET /agents/all/cron-runs/adherence-skipped. */
export type AdherenceSkipped = AdminSchemas["AdherenceSkipped"];
/** GET /agents/all/cron-runs/adherence-runs. */
export type AdherenceItemRuns = AdminSchemas["AdherenceItemRuns"];

/** Filters the adherence reads share (admin names: `repo`, `agent`, `command`). */
export interface AdherenceReadFilters {
  repo?: string;
  command?: string;
  agent?: string;
}

// ─── Error type ───────────────────────────────────────────────────────────────

export class AdminMetricsClientError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(`[${statusCode}] ${message}`);
    this.name = "AdminMetricsClientError";
  }
}

/**
 * The admin service did not answer within the client's timeout. Its own
 * Bun.serve idle timeout is 10s (the default; the platform's startAdmin()
 * does not set one) and it drops the socket silently, so the client gives up
 * first and says so.
 */
export class AdminMetricsTimeoutError extends AdminMetricsClientError {
  constructor(
    public readonly timeoutMs: number,
    path: string,
  ) {
    super(504, `admin request timed out after ${timeoutMs}ms: ${path}`);
    this.name = "AdminMetricsTimeoutError";
  }
}

/** Default client timeout; below the admin server's 10s idle timeout. */
export const ADMIN_REQUEST_TIMEOUT_MS = 8000;

// ─── Slim interface ───────────────────────────────────────────────────────────

export interface AdminMetricsClient {
  cronRunTokenStats(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<CronRunTokenStats>;
  adherenceSummary(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<AdherenceSummary>;
  /**
   * Runs, cost, tokens and duration by command, agent and day. Optional: only
   * the HTTP client implements it.
   */
  runsSummary?(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<RunsSummary>;
  /**
   * Per-run rows (with each run's steps) for one command, from the detailed
   * report's `itemRuns=all`. Optional: only the HTTP client implements it.
   */
  adherenceRuns?(params: {
    command: string;
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<AdherenceRunRow[]>;
  /** Adherence bucketed by day or week. Optional: only the HTTP client implements it. */
  adherenceTrend?(
    params: AdherenceReadFilters & {
      from?: string;
      to?: string;
      accountId?: string;
      bucket?: "day" | "week";
    },
  ): Promise<AdherenceTrend>;
  /** One command over a period and a baseline. Optional: only the HTTP client implements it. */
  adherenceCompare?(
    params: AdherenceReadFilters & {
      from: string;
      to: string;
      baselineFrom?: string;
      baselineTo?: string;
      accountId?: string;
      minRuns?: number;
    },
  ): Promise<AdherenceCompare>;
  /** Skipped-step rows, paged. Optional: only the HTTP client implements it. */
  adherenceSkippedSteps?(
    params: AdherenceReadFilters & {
      from?: string;
      to?: string;
      accountId?: string;
      limit?: number;
      offset?: number;
    },
  ): Promise<AdherenceSkipped>;
  /** Every run on one task or PR with its steps. Optional: only the HTTP client implements it. */
  adherenceItemRuns?(params: {
    itemId: string;
    command?: string;
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<AdherenceItemRuns>;
}

// ─── HTTP implementation ──────────────────────────────────────────────────────

/** Minimal `fetch` shape — injectable so the client is testable without
 * overriding any global (Bun shares the test process). Defaults to the
 * platform `fetch`. Mirrors task-store-client.ts's `FetchLike`. */
export type FetchLike = (
  input: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}>;

export class HttpAdminMetricsClient implements AdminMetricsClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(
    baseUrl: string,
    apiKey: string,
    fetchImpl?: FetchLike,
    timeoutMs: number = ADMIN_REQUEST_TIMEOUT_MS,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
  }

  private async fetch<T>(path: string): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AdminMetricsTimeoutError(this.timeoutMs, path));
      }, this.timeoutMs);
    });
    // The timer covers the body read too: a stalled body is a timeout.
    const request = (async () => {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new AdminMetricsClientError(
          res.status,
          await res.text().catch(() => "unknown error"),
        );
      }
      return (await res.json()) as T;
    })();
    request.catch(() => {}); // a late failure after the timeout is not unhandled
    try {
      return await Promise.race([request, timedOut]);
    } catch (e) {
      if (e instanceof AdminMetricsClientError) throw e;
      // A dropped connection or refused socket: typed, so callers degrade.
      throw new AdminMetricsClientError(
        502,
        `admin request failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private static query(params: object): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params) as Array<
      [string, string | number | undefined]
    >) {
      if (v !== undefined && v !== "") qs.set(k, String(v));
    }
    const s = qs.toString();
    return s ? `?${s}` : "";
  }

  async cronRunTokenStats(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<CronRunTokenStats> {
    // Aggregated across all agents server-side; `:id` reserved for future scope.
    return this.fetch<CronRunTokenStats>(
      `/agents/all/cron-runs/stats${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async adherenceSummary(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<AdherenceSummary> {
    return this.fetch<AdherenceSummary>(
      `/agents/all/cron-runs/adherence-summary${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async runsSummary(params: {
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<RunsSummary> {
    return this.fetch<RunsSummary>(
      `/agents/all/cron-runs/summary${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async adherenceRuns(params: {
    command: string;
    from?: string;
    to?: string;
    accountId?: string;
  }): Promise<AdherenceRunRow[]> {
    const report = await this.fetch<{ itemRuns?: AdherenceRunRow[] }>(
      `/agents/all/cron-runs/adherence${HttpAdminMetricsClient.query({ ...params, itemRuns: "all" })}`,
    );
    return report.itemRuns ?? [];
  }

  async adherenceTrend(
    params: Parameters<NonNullable<AdminMetricsClient["adherenceTrend"]>>[0],
  ): Promise<AdherenceTrend> {
    return this.fetch<AdherenceTrend>(
      `/agents/all/cron-runs/adherence-trend${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async adherenceCompare(
    params: Parameters<NonNullable<AdminMetricsClient["adherenceCompare"]>>[0],
  ): Promise<AdherenceCompare> {
    return this.fetch<AdherenceCompare>(
      `/agents/all/cron-runs/adherence-compare${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async adherenceSkippedSteps(
    params: Parameters<
      NonNullable<AdminMetricsClient["adherenceSkippedSteps"]>
    >[0],
  ): Promise<AdherenceSkipped> {
    return this.fetch<AdherenceSkipped>(
      `/agents/all/cron-runs/adherence-skipped${HttpAdminMetricsClient.query(params)}`,
    );
  }

  async adherenceItemRuns(
    params: Parameters<NonNullable<AdminMetricsClient["adherenceItemRuns"]>>[0],
  ): Promise<AdherenceItemRuns> {
    return this.fetch<AdherenceItemRuns>(
      `/agents/all/cron-runs/adherence-runs${HttpAdminMetricsClient.query(params)}`,
    );
  }
}
