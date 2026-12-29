/**
 * plugins/shipwright/scripts/security-drops.ts
 *
 * Counts the candidates security-scan Step 4 dropped, by reason, as flat
 * numeric metrics for the run record (the task store accepts only numbers in
 * `metrics`). Reasons are a closed set and nothing else from the tally is
 * copied out, so a value quoted in it cannot reach the store.
 *
 * CLI: `bun security-drops.ts <tally.json>` prints the metrics as JSON; exit 1
 * when the file is not a tally: `{recorded: N, dropped: [{entry, reason}]}`.
 */

import { readFileSync } from "node:fs";

/** Why a candidate was dropped. Meanings: security-scan Step 4. */
export const DROP_REASONS = [
  "declared_public",
  "check_present",
  "by_design",
  "not_sensitive",
  "not_reachable",
  "already_reported",
  "unconfirmed",
] as const;

export interface Tally {
  recorded: number;
  dropped: { reason: string }[];
}

export function parseTally(text: string): Tally {
  const fail = () =>
    new Error(
      "invalid tally: expected {recorded: number, dropped: [{entry, reason}]}",
    );
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parse error quotes the input, so it is not passed on.
    throw fail();
  }
  const { recorded, dropped } = (raw ?? {}) as Partial<Tally>;
  if (
    !Number.isInteger(recorded) ||
    (recorded as number) < 0 ||
    !Array.isArray(dropped) ||
    dropped.some((d) => typeof d?.reason !== "string")
  )
    throw fail();
  return { recorded: recorded as number, dropped };
}

/** `dropped.other` counts reasons outside DROP_REASONS. */
export function dropMetrics(tally: Tally): Record<string, number> {
  const counts = new Map<string, number>(
    [...DROP_REASONS, "other"].map((r) => [r, 0]),
  );
  for (const { reason } of tally.dropped) {
    const key = counts.has(reason) ? reason : "other";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    candidates: tally.recorded + tally.dropped.length,
    dropped: tally.dropped.length,
    ...Object.fromEntries([...counts].map(([r, n]) => [`dropped.${r}`, n])),
  };
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        dropMetrics(parseTally(readFileSync(process.argv[2] ?? "", "utf8"))),
      ),
    );
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
