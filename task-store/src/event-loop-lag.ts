/**
 * task-store/src/event-loop-lag.ts
 *
 * Event-loop lag sampler. Measures setInterval drift (not
 * perf_hooks.monitorEventLoopDelay, which Bun only partially supports) and
 * emits `event_loop_lag_ms` as a gauge. A single sample over the warn
 * threshold also logs one structured warning. A no-op when no Sentry client
 * with metrics is supplied.
 */

/** The slice of `Sentry.metrics` this module uses. */
export interface EventLoopLagClient {
  metrics?: {
    gauge: (name: string, value: number) => void;
  };
}

export interface EventLoopLagOptions {
  /** Sampling interval; env override applies when unset. */
  intervalMs?: number;
  /** Samples above this log a warning; env override applies when unset. */
  warnMs?: number;
  env?: Record<string, string | undefined>;
}

export const DEFAULT_LAG_INTERVAL_MS = 5000;
export const DEFAULT_LAG_WARN_MS = 500;

function positiveNumber(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export interface EventLoopLagSampler {
  stop: () => void;
}

const NOOP_SAMPLER: EventLoopLagSampler = { stop: () => {} };

export function enableEventLoopLag(
  sentryClient?: EventLoopLagClient,
  now: () => number = () => performance.now(),
  options: EventLoopLagOptions = {},
): EventLoopLagSampler {
  const metrics = sentryClient?.metrics;
  if (!metrics) return NOOP_SAMPLER;

  const env = options.env ?? process.env;
  const intervalMs =
    positiveNumber(options.intervalMs) ??
    positiveNumber(env.SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_INTERVAL_MS) ??
    DEFAULT_LAG_INTERVAL_MS;
  const warnMs =
    positiveNumber(options.warnMs) ??
    positiveNumber(env.SHIPWRIGHT_TASK_STORE_EVENT_LOOP_LAG_WARN_MS) ??
    DEFAULT_LAG_WARN_MS;

  let expectedAt = now() + intervalMs;
  const timer = setInterval(() => {
    const t = now();
    const lagMs = Math.max(0, t - expectedAt);
    expectedAt = t + intervalMs;
    metrics.gauge("event_loop_lag_ms", lagMs);
    if (lagMs > warnMs) {
      console.warn(
        JSON.stringify({
          event: "event_loop_lag",
          lagMs: Math.round(lagMs),
          thresholdMs: warnMs,
        }),
      );
    }
  }, intervalMs);
  timer.unref?.();

  return { stop: () => clearInterval(timer) };
}
