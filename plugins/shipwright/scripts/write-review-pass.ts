#!/usr/bin/env bun
// Review Step 11a in one call: build the review-pass payload, add the run
// stamp and POST it to `$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/review-passes`.
//
// Prints ONE line. Success: `Review pass recorded ...`. Failure (build error,
// non-2xx with its code, missing PR record id): `Warning: review pass write
// failed — continuing (non-fatal): <exact reason>`. Always exits 0 so the
// review goes on to Step 11b. `--help` / `-h` prints the usage line and any
// other unknown `--` flag prints a warning; neither reads input or POSTs.
//
// Every pass carries a scan status: the passed `scan`, else the result
// check-review-disclosure.ts saved for this head commit under the home directory,
// else `skipped` (reason `not_public`) for a private or internal PR repo, else
// `not_recorded`. Finding it never fails or blocks the write.
//
// CLI (JSON arg or stdin; same input as build-review-pass-payload.ts, plus an
// optional `prRecordId`, else `--pr-record-id <id>`, else env PR_RECORD_ID):
//   bun run plugins/shipwright/scripts/write-review-pass.ts '{"commitSha":"abc","verdict":"COMMENT","reviewers":["shipwright:code-reviewer"],"verifierRan":false,"findings":[],"postedComments":[]}'

import { join } from "node:path";
import {
  buildReviewPassPayload,
  type PassPayload,
  type PassPayloadInput,
} from "./build-review-pass-payload";
import { classifyPrRepo, ghLookup, type RepoLookup } from "./review-visibility";
import { readScanResult, type ScanRecord, scanResultHome } from "./scan-result";
import { buildStamp } from "./stamp";

export type WriteInput = PassPayloadInput & { prRecordId?: string };
export type Env = Record<string, string | undefined>;
export type FetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ status: number; ok: boolean; json?: () => Promise<unknown> }>;

export type VisibilityLookup = Pick<RepoLookup, "repoVisibility">;

/** Limit on the PR record read, so it cannot hold up the pass write. */
const RECORD_TIMEOUT_MS = 10_000;
const NOT_RECORDED: ScanRecord = { status: "not_recorded" };

export type StampFields = { pluginVersion?: string; stampModel?: string };

/** Build the payload; throws a plain Error with the exact reason on bad input. */
export function assemblePayload(input: WriteInput): PassPayload {
  if (
    input == null ||
    !Array.isArray(input.reviewers) ||
    !Array.isArray(input.findings)
  ) {
    throw new Error('Input JSON needs "reviewers" and "findings" arrays');
  }
  return buildReviewPassPayload({
    ...input,
    verifierRan: input.verifierRan === true,
    postedComments: input.postedComments ?? [],
  });
}

/** Run stamp as payload fields; nulls omitted. Empty when the stamp fails. */
export function stampFields(
  env: Env,
  pluginRoot = join(import.meta.dir, ".."),
): StampFields {
  try {
    const s = buildStamp({ pluginRoot, autonomous: false, env });
    return {
      ...(s.pluginVersion ? { pluginVersion: s.pluginVersion } : {}),
      ...(s.model ? { stampModel: s.model } : {}),
    };
  } catch {
    return {};
  }
}

export function mergeStamp(
  payload: PassPayload,
  stamp: StampFields,
): PassPayload & StampFields {
  return { ...payload, ...stamp };
}

export const failureLine = (reason: string): string =>
  `Warning: review pass write failed — continuing (non-fatal): ${reason}`;

export type WriteResult = { ok: boolean; line: string };

// Keyed by WriteInput so the typecheck fails when a field is added or renamed.
const INPUT_FIELDS: Record<keyof WriteInput, string> = {
  commitSha: "commitSha",
  reviewCycle: "reviewCycle",
  verdict: "verdict (APPROVE|COMMENT|REQUEST_CHANGES)",
  reviewers: "reviewers[]",
  fallbackModel: "fallbackModel",
  verifierRan: "verifierRan",
  findings:
    "findings[] {title, file, line, sources, posted, substantiated, severity, category, confidence, criteriaCoverage, siblingsRelied, advisory, originalText}",
  postedComments: "postedComments[] {id, path, line, threadId}",
  rewritten: "rewritten[] {kind, path, line, original}",
  staged: "staged",
  linkedTask: "linkedTask",
  siblingsOpened: "siblingsOpened",
  siblingMode: "siblingMode",
  scan: "scan {status, reason, durationMs}",
  prRecordId: "prRecordId",
};

/** The one line `--help` prints. */
export const USAGE = `Usage: write-review-pass.ts [--pr-record-id <id>] ['<input JSON>' | JSON on stdin]; input fields: ${Object.values(INPUT_FIELDS).join(", ")}`;

/** What the CLI was asked to do. */
export type CliArgs =
  | { kind: "help" }
  | { kind: "unknown-flag"; flag: string }
  | { kind: "write"; prRecordId?: string; inputArg?: string };

/** Parse argv (after the script path). Help wins over everything else. */
export function parseCliArgs(args: string[]): CliArgs {
  if (args.some((a) => a === "--help" || a === "-h")) return { kind: "help" };
  let prRecordId: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--pr-record-id") prRecordId = args[++i];
    else if (arg.startsWith("--")) return { kind: "unknown-flag", flag: arg };
    else rest.push(arg);
  }
  return { kind: "write", prRecordId, inputArg: rest[0] };
}

/** The scan to record when the caller passed none. Never throws. */
async function findScan(opts: {
  recordUrl: string;
  token: string;
  commitSha: string | undefined;
  env: Env;
  fetchFn: FetchFn;
  lookup: VisibilityLookup;
}): Promise<ScanRecord> {
  try {
    const res = await opts.fetchFn(opts.recordUrl, {
      method: "GET",
      headers: { Authorization: `Bearer ${opts.token}` },
      signal: AbortSignal.timeout(RECORD_TIMEOUT_MS),
    });
    if (!res.ok) return NOT_RECORDED;
    const record = (await res.json?.()) as {
      repo?: unknown;
      prNumber?: unknown;
    };
    const { repo, prNumber } = record;
    if (typeof repo !== "string" || typeof prNumber !== "number")
      return NOT_RECORDED;
    const saved = readScanResult(scanResultHome(opts.env), {
      repo,
      prNumber,
      commitSha: opts.commitSha ?? "",
    });
    if (saved.kind === "found") return saved.scan;
    if (saved.kind === "unreadable") return NOT_RECORDED;
    // A failed lookup classifies as public, so it ends as not_recorded.
    const visibility = await opts.lookup.repoVisibility(repo);
    return classifyPrRepo(visibility) === "private"
      ? { status: "skipped", reason: "not_public" }
      : NOT_RECORDED;
  } catch {
    return NOT_RECORDED;
  }
}

export async function writeReviewPass(opts: {
  input: WriteInput;
  prRecordId?: string;
  env: Env;
  fetchFn: FetchFn;
  pluginRoot?: string;
  lookup?: VisibilityLookup;
}): Promise<WriteResult> {
  const fail = (reason: string): WriteResult => ({
    ok: false,
    line: failureLine(reason),
  });
  let payload: PassPayload;
  try {
    payload = assemblePayload(opts.input);
  } catch (e) {
    return fail(
      `payload build failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const id = (
    opts.prRecordId ??
    opts.input?.prRecordId ??
    opts.env.PR_RECORD_ID ??
    ""
  ).trim();
  if (id === "") return fail("PR_RECORD_ID is missing");
  const base = (opts.env.SHIPWRIGHT_TASK_STORE_URL ?? "")
    .trim()
    .replace(/\/+$/, "");
  const token = (opts.env.SHIPWRIGHT_TASK_STORE_TOKEN ?? "").trim();
  if (base === "") return fail("SHIPWRIGHT_TASK_STORE_URL is not set");
  if (token === "") return fail("SHIPWRIGHT_TASK_STORE_TOKEN is not set");
  const recordUrl = `${base}/prs/${encodeURIComponent(id)}`;
  if (!payload.privateScanStatus) {
    const scan = await findScan({
      recordUrl,
      token,
      commitSha: opts.input.commitSha,
      env: opts.env,
      fetchFn: opts.fetchFn,
      lookup: opts.lookup ?? ghLookup,
    });
    // Replace all three, so a passed scan with no status leaves nothing behind.
    payload = assemblePayload({ ...opts.input, scan });
  }
  const body = mergeStamp(payload, stampFields(opts.env, opts.pluginRoot));
  try {
    const res = await opts.fetchFn(`${recordUrl}/review-passes`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status < 200 || res.status > 299)
      return fail(`POST /prs/${id}/review-passes returned HTTP ${res.status}`);
    return {
      ok: true,
      line: `Review pass recorded for PR record ${id} (HTTP ${res.status})`,
    };
  } catch (e) {
    return fail(
      `POST /prs/${id}/review-passes request failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

async function runWrite(
  prRecordId: string | undefined,
  inputArg: string | undefined,
): Promise<WriteResult> {
  try {
    const raw =
      inputArg && inputArg.length > 0 ? inputArg : await Bun.stdin.text();
    let input: WriteInput;
    try {
      input = JSON.parse(raw) as WriteInput;
    } catch (e) {
      throw new Error(`Invalid input: ${String(e)}`);
    }
    return await writeReviewPass({
      input,
      prRecordId,
      env: process.env,
      fetchFn: (url, init) => fetch(url, init),
    });
  } catch (e) {
    return {
      ok: false,
      line: failureLine(
        `payload build failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    };
  }
}

if (import.meta.main) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.kind === "help") console.log(USAGE);
  else if (cli.kind === "unknown-flag")
    console.log(failureLine(`unknown flag ${cli.flag}`));
  else console.log((await runWrite(cli.prRecordId, cli.inputArg)).line);
}
