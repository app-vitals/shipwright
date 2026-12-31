#!/usr/bin/env bun
/**
 * plugins/shipwright/scripts/reliability/findings.ts
 *
 * The reliability step of the error scan: reads the watched services' signals,
 * applies the default or per-repo thresholds and adds one finding per
 * (service, signal) to the scan's result file.
 *
 *   bun findings.ts --repo org/repo --prior PRIOR.json --result RESULT.json [--dir DIR]
 *
 * RESULT.json is rewritten only when there is something to record, so a repo
 * without reliability.yml, or with no configured provider, is left as it was.
 *
 * A finding holds only structured data. No log or event message, reason text or
 * trace id is ever copied into one or printed.
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  type PriorFinding,
  RELIABILITY_PREFIX,
  type ScanResult,
} from "../error-patrol/repo-filter.ts";
import {
  collect,
  defaultProviders,
  type ProviderSets,
  type ReliabilityReport,
} from "./collect.ts";
import { loadReliabilityConfig } from "./config.ts";

/** A signal fires at or above its threshold. */
export const DEFAULT_THRESHOLDS = {
  restart_count: 3,
  memory_limit_utilization: 0.9,
  volume_utilization: 0.85,
  eviction_count: 1,
  oom_kill_count: 1,
  unhealthy_count: 5,
  error_count: 10,
};

type Signal = keyof typeof DEFAULT_THRESHOLDS;
type Kind = keyof ProviderSets;
type Thresholds = Record<Signal, number>;

const SIGNAL_KIND: Record<Signal, Kind> = {
  restart_count: "metrics",
  memory_limit_utilization: "metrics",
  volume_utilization: "metrics",
  eviction_count: "events",
  oom_kill_count: "events",
  unhealthy_count: "events",
  error_count: "logs",
};

const EVENT_SIGNALS = new Map<string, Signal>([
  ["Evicted", "eviction_count"],
  ["OOMKilling", "oom_kill_count"],
  ["OOMKilled", "oom_kill_count"],
  ["Unhealthy", "unhealthy_count"],
]);
const ERROR_SEVERITIES = new Set(["error", "fatal"]);

/** The providers' read window: a fixed error's old data is in it this long. */
const WINDOW_MS = 24 * 60 * 60 * 1000;

const isSignal = (name: string): name is Signal =>
  Object.hasOwn(DEFAULT_THRESHOLDS, name);

const safeName = (service: string): string =>
  service.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80) || "service";

/**
 * Stable per (signal, service) and valid in a branch name. The hash keeps one
 * id from being a `-` prefix of another, which task dedup would match on.
 */
export function fingerprintFor(signal: string, service: string): string {
  const slug =
    service
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      .replace(/^-+|-+$/g, "") || "service";
  const hash = createHash("sha256")
    .update(`${signal}\0${service}`)
    .digest("hex")
    .slice(0, 8);
  return `${RELIABILITY_PREFIX}${signal}-${slug}-${hash}`;
}

interface Observation {
  signal: Signal;
  service: string;
  value: number;
  /** Events or log entries counted; 1 for a metric. */
  count: number;
  /** Latest provider timestamp, in ms; NaN when none was readable. */
  at: number;
}

/** One observation per (signal, service): the highest metric, or the count. */
function observe(report: ReliabilityReport): Map<string, Observation> {
  const seen = new Map<string, Observation>();
  const add = (
    signal: Signal,
    service: string,
    timestamp: string,
    metric?: number,
  ) => {
    const id = fingerprintFor(signal, service);
    const at = Date.parse(timestamp);
    const before = seen.get(id);
    if (!before) {
      const value = metric ?? 1;
      seen.set(id, { signal, service, value, count: 1, at });
      return;
    }
    if (metric === undefined) {
      before.count++;
      before.value++;
    } else before.value = Math.max(before.value, metric);
    if (!(before.at >= at) && !Number.isNaN(at)) before.at = at;
  };

  for (const m of report.metrics.items)
    if (
      isSignal(m.metric) &&
      SIGNAL_KIND[m.metric] === "metrics" &&
      Number.isFinite(m.value)
    )
      add(m.metric, m.service, m.timestamp, m.value);
  for (const e of report.events.items) {
    const signal = EVENT_SIGNALS.get(e.reason);
    if (signal) add(signal, e.service, e.timestamp);
  }
  for (const l of report.logs.items)
    if (ERROR_SEVERITIES.has(l.severity.toLowerCase()))
      add("error_count", l.service, l.timestamp);
  return seen;
}

export interface MergeResult {
  findings: (ScanResult["findings"][number] & { taskId?: null })[];
  metrics: Pick<
    ScanResult["metrics"],
    "new" | "regressed" | "unchanged" | "resolved"
  >;
}

/** The findings to record, given what fired now and what the store holds. */
export function mergeFindings(
  report: ReliabilityReport,
  thresholds: Thresholds,
  prior: PriorFinding[],
  opts: { repo: string; now: number },
): MergeResult {
  const metrics = { new: 0, regressed: 0, unchanged: 0, resolved: 0 };
  const findings: MergeResult["findings"] = [];
  const known = new Map(
    prior
      .filter((p) => p.fingerprint.startsWith(RELIABILITY_PREFIX))
      .map((p) => [p.fingerprint, p]),
  );
  const firing = new Set<string>();

  for (const [fingerprint, o] of observe(report)) {
    const threshold = thresholds[o.signal];
    if (o.value < threshold) continue;
    firing.add(fingerprint);
    const before = known.get(fingerprint);
    let reopened = false;
    if (!before) metrics.new++;
    else if (before.status === "open") metrics.unchanged++;
    else if (before.status === "resolved") {
      const since =
        opts.now - Date.parse(String(before.detail?.resolvedAt ?? ""));
      if (since < WINDOW_MS) continue;
      reopened = true;
      metrics.regressed++;
    } else continue; // held or suppressed

    const lastSeen = new Date(
      Number.isNaN(o.at) ? opts.now : o.at,
    ).toISOString();
    const service = safeName(o.service);
    findings.push({
      fingerprint,
      status: "open",
      // A recurrence is filed again, so it must not keep an old task.
      ...(reopened ? { taskId: null } : {}),
      detail: {
        kind: "reliability",
        signal: o.signal,
        service,
        title: `${service}: ${o.signal} over threshold`,
        culprit: service,
        repo: opts.repo,
        value: Math.round(o.value * 10_000) / 10_000,
        threshold,
        count: o.count,
        userCount: 0,
        firstSeen: before?.detail?.firstSeen ?? lastSeen,
        lastSeen,
      },
    });
  }

  for (const [fingerprint, p] of known) {
    if (p.status !== "open" || p.taskId || firing.has(fingerprint)) continue;
    const signal = String(p.detail?.signal ?? "");
    if (!isSignal(signal)) continue;
    const read = report[SIGNAL_KIND[signal]];
    if (read.provider === null || read.truncated) continue;
    metrics.resolved++;
    findings.push({
      fingerprint,
      status: "resolved",
      detail: {
        ...p.detail,
        resolvedAt: new Date(opts.now).toISOString(),
      },
    });
  }
  return { findings, metrics };
}

export interface FindingsDeps {
  env: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  now?: () => number;
  providers?: ProviderSets;
}

const USAGE =
  "Usage: findings.ts --repo org/repo --prior PRIOR.json --result RESULT.json [--dir DIR]";

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function runFindings(
  argv: string[],
  deps: FindingsDeps,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const repo = arg(argv, "repo");
  const priorPath = arg(argv, "prior");
  const resultPath = arg(argv, "result");
  if (!repo || !priorPath || !resultPath)
    return { code: 2, stdout: "", stderr: USAGE };
  const notes: string[] = [];
  const done = (code: number, stdout = "") => ({
    code,
    stdout,
    stderr: notes.join("\n"),
  });

  try {
    const config = loadReliabilityConfig(arg(argv, "dir") ?? process.cwd());
    if (!config) return done(0);
    const providers =
      deps.providers ?? defaultProviders(deps.env, deps.fetchFn);
    if (Object.values(providers).every((p) => p.length === 0)) return done(0);

    const thresholds: Thresholds = { ...DEFAULT_THRESHOLDS };
    for (const [name, value] of Object.entries(config.thresholds)) {
      if (isSignal(name)) thresholds[name] = value;
      else notes.push(`unknown threshold: ${name}`);
    }

    const report = await collect(config, providers);
    for (const kind of ["metrics", "events", "logs"] as const)
      for (const s of report[kind].skipped)
        notes.push(`${kind}: skipped ${s.provider}: ${s.reason}`);
    if (report.unavailable.length > 0)
      notes.push(`unavailable: ${report.unavailable.join(", ")}`);

    const prior = JSON.parse(readFileSync(priorPath, "utf8"));
    const result: ScanResult = JSON.parse(readFileSync(resultPath, "utf8"));
    const merged = mergeFindings(report, thresholds, prior, {
      repo,
      now: (deps.now ?? Date.now)(),
    });
    const summary = JSON.stringify({ reliability: merged.metrics });
    if (merged.findings.length === 0) return done(0, summary);

    result.findings.push(...merged.findings);
    for (const key of ["new", "regressed", "unchanged", "resolved"] as const)
      result.metrics[key] = (result.metrics[key] ?? 0) + merged.metrics[key];
    const { new: added, regressed, resolved } = merged.metrics;
    if (added + regressed + resolved > 0) result.outcome = "ok";
    writeFileSync(resultPath, JSON.stringify(result));
    return done(0, summary);
  } catch (e) {
    // Only the config loader's messages are free of file and payload content.
    const safe =
      e instanceof Error && e.message.startsWith(".shipwright/")
        ? e.message
        : `failed (${e instanceof Error ? e.name : "unknown"})`;
    notes.push(`reliability: ${safe}; result unchanged`);
    return done(1);
  }
}

if (import.meta.main) {
  const r = await runFindings(process.argv, { env: process.env });
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exit(r.code);
}
