#!/usr/bin/env bun
// Review Step 11a in one call: build the review-pass payload, add the run
// stamp and POST it to `$SHIPWRIGHT_TASK_STORE_URL/prs/${PR_RECORD_ID}/review-passes`.
//
// Prints ONE line. Success: `Review pass recorded ...`. Failure (build error,
// non-2xx with its code, missing PR record id): `Warning: review pass write
// failed — continuing (non-fatal): <exact reason>`. Always exits 0 so the
// review goes on to Step 11b.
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
import { buildStamp } from "./stamp";

export type WriteInput = PassPayloadInput & { prRecordId?: string };
export type Env = Record<string, string | undefined>;
export type FetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; ok: boolean }>;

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

export async function writeReviewPass(opts: {
  input: WriteInput;
  prRecordId?: string;
  env: Env;
  fetchFn: FetchFn;
  pluginRoot?: string;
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
  const body = mergeStamp(payload, stampFields(opts.env, opts.pluginRoot));
  try {
    const res = await opts.fetchFn(
      `${base}/prs/${encodeURIComponent(id)}/review-passes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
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

if (import.meta.main) {
  const args = process.argv.slice(2);
  let prRecordId: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--pr-record-id") prRecordId = args[++i];
    else rest.push(args[i] as string);
  }
  let result: WriteResult;
  try {
    const raw =
      rest[0] && rest[0].length > 0 ? rest[0] : await Bun.stdin.text();
    let input: WriteInput;
    try {
      input = JSON.parse(raw) as WriteInput;
    } catch (e) {
      throw new Error(`Invalid input: ${String(e)}`);
    }
    result = await writeReviewPass({
      input,
      prRecordId,
      env: process.env,
      fetchFn: (url, init) => fetch(url, init),
    });
  } catch (e) {
    result = {
      ok: false,
      line: failureLine(
        `payload build failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    };
  }
  console.log(result.line);
}
