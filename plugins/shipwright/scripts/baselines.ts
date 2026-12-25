/**
 * plugins/shipwright/scripts/baselines.ts
 *
 * Shrink-only baselines for patterns. A baseline lists the known violations of
 * one pattern, matched by file plus snippet (never line numbers, so unrelated
 * edits do not churn it). A run classifies violations as:
 *   - new:   not in the baseline (fails)
 *   - known: in the baseline (passes)
 *   - stale: a baseline entry with no matching violation (fails until removed)
 *
 * The runner never adds entries: `updateBaseline` only removes stale ones, and
 * `initBaseline` is a separate explicit step that refuses to overwrite.
 * Self-contained (node:fs/path only).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Violation {
  file: string;
  snippet: string;
}

export interface BaselineFile {
  version: 1;
  entries: Violation[];
}

export interface Classification<T extends Violation = Violation> {
  new: T[];
  known: T[];
  stale: Violation[];
}

const key = (v: Violation) => JSON.stringify([v.file, v.snippet]);

const compare = (a: Violation, b: Violation) =>
  a.file < b.file
    ? -1
    : a.file > b.file
      ? 1
      : a.snippet < b.snippet
        ? -1
        : a.snippet > b.snippet
          ? 1
          : 0;

/** Normalize to `{file, snippet}` only, sorted. Duplicates are kept (a multiset). */
function normalize(list: Violation[]): Violation[] {
  return list
    .map((v) => ({ file: v.file, snippet: v.snippet }))
    .sort(compare);
}

/** Read a baseline; a missing file is an empty baseline. Errors name the file. */
export function readBaseline(path: string): Violation[] {
  if (!existsSync(path)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: invalid JSON: ${(e as Error).message}`);
  }
  const entries = (raw as BaselineFile | null)?.entries;
  if (!Array.isArray(entries))
    throw new Error(`${path}: entries: must be an array`);
  for (const [i, e] of entries.entries()) {
    if (typeof e?.file !== "string" || typeof e?.snippet !== "string")
      throw new Error(`${path}: entries[${i}]: file and snippet must be strings`);
  }
  return normalize(entries);
}

/** Stable on-disk form: sorted entries, 2-space JSON, trailing newline. */
export function serializeBaseline(entries: Violation[]): string {
  const body: BaselineFile = { version: 1, entries: normalize(entries) };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/**
 * Classify violations against a baseline. Matching is multiset-aware: two
 * identical violations need two baseline entries; surplus ones are new, and
 * surplus entries are stale.
 */
export function classify<T extends Violation>(
  violations: T[],
  baseline: Violation[],
): Classification<T> {
  const remaining = new Map<string, Violation[]>();
  for (const b of baseline) {
    const k = key(b);
    remaining.set(k, [...(remaining.get(k) ?? []), b]);
  }
  const result: Classification<T> = { new: [], known: [], stale: [] };
  for (const v of violations) {
    const bucket = remaining.get(key(v));
    if (bucket?.length) {
      bucket.pop();
      result.known.push(v);
    } else {
      result.new.push(v);
    }
  }
  for (const bucket of remaining.values()) result.stale.push(...bucket);
  return {
    // new/known keep extra fields (line, patternId); stale come from baseline
    // entries, so they stay `{file, snippet}`.
    new: [...result.new].sort(compare),
    known: [...result.known].sort(compare),
    stale: normalize(result.stale),
  };
}

/** True when the run must fail: any new violation or any stale entry. */
export const failed = (c: Classification<Violation>) =>
  c.new.length > 0 || c.stale.length > 0;

/**
 * `--update-baseline`: write the baseline back with stale entries removed.
 * Never adds: new violations are ignored. Returns the removed entries.
 */
export function updateBaseline(
  path: string,
  violations: Violation[],
): Violation[] {
  const baseline = readBaseline(path);
  const { known, stale } = classify(violations, baseline);
  if (stale.length > 0) writeFileSync(path, serializeBaseline(known));
  return stale;
}

/**
 * `--init-baseline`: create the first baseline for a pattern from the current
 * violations. Refuses when a baseline already exists, so growth is never a
 * side effect of a normal run.
 */
export function initBaseline(path: string, violations: Violation[]): void {
  if (existsSync(path))
    throw new Error(`${path}: baseline already exists; init only creates the first one`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeBaseline(violations));
}
