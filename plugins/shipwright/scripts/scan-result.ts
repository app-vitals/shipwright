/**
 * plugins/shipwright/scripts/scan-result.ts
 *
 * The saved result of the private-detail check, so `write-review-pass.ts` can
 * record a scan status the caller did not pass. Keyed by repo, PR number and
 * head commit. Holds only that identity plus status, reason and duration: never
 * review text or private originals. Lives under the user's home directory, which
 * both scripts resolve on their own: the review's workspace root is only a shell
 * variable, so the writer never sees it.
 *
 * Standalone by design: no @app-vitals/agent-lib import, so the plugin stays
 * installable from the plugin cache.
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type ScanIdentity = {
  /** "org/repo" of the pull request. */
  repo: string;
  prNumber: number;
  /** Head commit the review was made on. */
  commitSha: string;
};

export type ScanRecord = {
  status: string;
  reason?: string;
  durationMs?: number;
};

export type SavedScan =
  | { kind: "found"; scan: ScanRecord }
  | { kind: "absent" }
  | { kind: "unreadable" };

// The task store rejects a pass whose scan fields are outside these bounds.
const MAX_TEXT_LENGTH = 500;
const MAX_DURATION_MS = 3_600_000;

const isText = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_TEXT_LENGTH;

/** Only the three scan fields, each kept only when the task store accepts it. */
function toRecord(raw: unknown): ScanRecord | null {
  const r = raw as Partial<Record<keyof ScanRecord, unknown>> | null;
  if (!isText(r?.status)) return null;
  const ms = r.durationMs;
  return {
    status: r.status,
    ...(isText(r.reason) ? { reason: r.reason } : {}),
    ...(typeof ms === "number" && ms >= 0 && ms <= MAX_DURATION_MS
      ? { durationMs: ms }
      : {}),
  };
}

export function scanResultHome(
  env: Record<string, string | undefined>,
): string {
  return env.HOME?.trim() || homedir();
}

/** Null when any part of the identity is missing or unsafe in a file name. */
export function scanResultPath(home: string, id: ScanIdentity): string | null {
  const { repo, prNumber, commitSha } = id;
  if (
    typeof home !== "string" ||
    home === "" ||
    typeof repo !== "string" ||
    !/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(repo) ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0 ||
    typeof commitSha !== "string" ||
    !/^[\w-]+$/.test(commitSha)
  ) {
    return null;
  }
  const slug = repo.toLowerCase().replace("/", "__");
  return join(
    home,
    ".shipwright",
    "scan-results",
    `${slug}_${prNumber}_${commitSha}.json`,
  );
}

/** Drop an earlier run's result for this head. Never throws. */
export function clearScanResult(home: string, id: ScanIdentity): void {
  try {
    const path = scanResultPath(home, id);
    if (path) rmSync(path, { force: true });
  } catch {
    // The check must never fail on its own bookkeeping.
  }
}

/** Never throws: a result that cannot be saved is simply not there later. */
export function saveScanResult(
  home: string,
  id: ScanIdentity,
  result: ScanRecord,
): void {
  try {
    const path = scanResultPath(home, id);
    const scan = toRecord(result);
    if (!path || !scan) return;
    mkdirSync(dirname(path), { recursive: true });
    const { repo, prNumber, commitSha } = id;
    // Write then rename, so a reader never sees half a file.
    writeFileSync(
      `${path}.tmp`,
      JSON.stringify({ repo, prNumber, commitSha, ...scan }),
    );
    renameSync(`${path}.tmp`, path);
  } catch {
    // Same rule as above.
  }
}

/** `absent` when no file was saved; `unreadable` when it cannot be trusted. */
export function readScanResult(home: string, id: ScanIdentity): SavedScan {
  const path = scanResultPath(home, id);
  if (!path) return { kind: "absent" };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as ScanIdentity;
    const scan = toRecord(raw);
    if (
      !scan ||
      raw.repo.toLowerCase() !== id.repo.toLowerCase() ||
      raw.prNumber !== id.prNumber ||
      raw.commitSha !== id.commitSha
    ) {
      return { kind: "unreadable" };
    }
    return { kind: "found", scan };
  } catch (e) {
    return (e as { code?: string }).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "unreadable" };
  }
}
