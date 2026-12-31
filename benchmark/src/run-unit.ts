/**
 * Runs one unit (case, reviewer, model, repetition) and records it. The unit
 * gets one new folder, laid out as in benchmark/docs/launch-trial.md, which is
 * deleted when the unit ends. Nothing is posted anywhere.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { writeReviewInputs } from "../../plugins/shipwright/scripts/build-review-inputs.ts";
import pkg from "../package.json" with { type: "json" };
import { type PreparedCheckout, prepareCheckout } from "./checkout.ts";
import {
  type ClientResult,
  type ClientRunner,
  spawnClient,
} from "./client-command.ts";
import { type Credential, redactor } from "./credential.ts";
import type { Case, SetInfo } from "./format.ts";
import type { GitRunner } from "./git-command.ts";
import { buildLaunch } from "./launch-args.ts";
import { type LaunchResponse, parseLaunchResponse } from "./launch-response.ts";
import {
  pluginVersion,
  readPluginCopy,
  writePluginCopy,
} from "./plugin-copy.ts";
import { promptVersion } from "./prompt-version.ts";
import {
  type Attempt,
  RecordExistsError,
  recordPath,
  type UnitRecord,
  type Usage,
  writeRecord,
} from "./record.ts";
import { outputViolations } from "./review-output.ts";
import { reviewerPrompt } from "./reviewer-prompt.ts";
import type { Reviewer } from "./reviewers.ts";

export interface UnitOptions {
  runId: string;
  set: Pick<SetInfo, "id" | "contentHash">;
  testCase: Case;
  reviewer: Reviewer;
  /** The model as named to the client. */
  model: string;
  /** From 1. */
  repetition: number;
  /** The operator's own name for the reviewer's version. */
  promptLabel?: string;
  resultsDir: string;
  credential: Credential;
  /** Absolute path of the model client. */
  claudePath: string;
  /** From readClientVersion. */
  clientVersion: string;
  /** PATH of the client. Entries that are not absolute are dropped. */
  searchPath: string;
  /** Of each attempt. */
  timeoutMs: number;
  /** Of the whole unit: a retry gets what the first attempt did not spend. */
  maxBudgetUsd: number;
  /** One line per finished unit. */
  log?: (line: string) => void;
  runClient?: ClientRunner;
  runGit?: GitRunner;
  /** Milliseconds of a clock that only goes forward. */
  now?: () => number;
  /** Where the unit's folder is made. */
  parentDir?: string;
  /** As in repoLocation; the environment's when absent. */
  overrides?: string;
}

const ATTEMPTS = 2;
/** Starts the error of a run that answered, but not with valid contract output. */
export const CONTRACT_FAILURE =
  "the answer is not valid review contract output";
const STDERR_KEPT = 500;

type Redact = (text: string) => string;

/** Every text in a value redacted, before JSON can escape it. */
function redactAll<T>(value: T, redact: Redact): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactAll(v, redact)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, redactAll(v, redact)]),
  ) as T;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Why an ended run gave no valid answer, or null when it gave one. */
function failureOf(
  { exitCode, timedOut }: ClientResult,
  response: LaunchResponse | null,
  parseError: string | null,
  timeoutMs: number,
): string | null {
  if (timedOut) return `the client timed out after ${timeoutMs} ms`;
  if (response && (response.isError || response.endedAs !== "success"))
    return `the run ended with an error (${response.endedAs})`;
  if (exitCode !== 0)
    return exitCode === null
      ? "a signal ended the client"
      : `the client ended with exit code ${exitCode}`;
  if (!response) return parseError;
  const violations = outputViolations(response.contract);
  if (violations.length === 0) return null;
  const list = violations.map((v) => `${v.field} ${v.message}`).join("; ");
  return `${CONTRACT_FAILURE}: ${list}`;
}

/** Runs the client once. Whatever happens to it becomes the attempt's error. */
async function attempt(
  run: () => Promise<ClientResult>,
  timeoutMs: number,
  redact: Redact,
  now: () => number,
): Promise<{ attempt: Attempt; retry: boolean }> {
  const start = now();
  let result: ClientResult | null = null;
  let error: string | null = null;
  try {
    result = await run();
  } catch (e) {
    error = `the client did not run: ${messageOf(e)}`;
  }
  const wallTimeMs = Math.round(now() - start);

  let response: LaunchResponse | null = null;
  if (result) {
    try {
      response = parseLaunchResponse(result.stdout);
    } catch (e) {
      error = messageOf(e);
    }
    error = failureOf(result, response, error, timeoutMs);
    // Redacted before it is shortened, which could cut the credential in two.
    const stderr = redact(result.stderr).trim().slice(-STDERR_KEPT);
    if (error && stderr) error += `; stderr: ${stderr}`;
  }
  return {
    attempt: {
      status: error === null ? "ok" : "failed",
      rawResponse: response?.answer ?? null,
      reportedModel: response?.reportedModel ?? null,
      usage: response?.usage ?? null,
      costUsd: response?.costUsd ?? null,
      wallTimeMs,
      error,
    },
    // Live review retries any failure. The benchmark's own limits are the
    // exception: a second attempt would only spend up to them again.
    retry:
      error !== null &&
      !result?.timedOut &&
      response?.endedAs !== "error_max_budget_usd",
  };
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function totals(attempts: Attempt[]) {
  const spent = attempts.flatMap(({ usage, costUsd }) =>
    usage && costUsd !== null ? [{ usage, costUsd }] : [],
  );
  const tokens = (key: keyof Usage) => sum(spent.map((s) => s.usage[key]));
  return {
    usage:
      spent.length === 0
        ? null
        : {
            inputTokens: tokens("inputTokens"),
            outputTokens: tokens("outputTokens"),
            cacheCreationInputTokens: tokens("cacheCreationInputTokens"),
            cacheReadInputTokens: tokens("cacheReadInputTokens"),
          },
    costUsd: spent.length === 0 ? null : sum(spent.map((s) => s.costUsd)),
    spendComplete: spent.length === attempts.length,
    wallTimeMs: sum(attempts.map((a) => a.wallTimeMs)),
  };
}

/** Attempts the review in the unit's folder. */
async function review(
  options: UnitOptions,
  prepared: PreparedCheckout,
  redact: Redact,
): Promise<{ attempts: Attempt[]; promptVersion: string }> {
  const {
    reviewer,
    credential,
    timeoutMs,
    runClient = spawnClient,
    now = () => performance.now(),
  } = options;
  const root = dirname(prepared.dir);
  const pluginDir = join(root, "plugin");
  writePluginCopy(readPluginCopy(reviewer.pluginDir), pluginDir);
  // Of the copy, which is what the run loads.
  const version = promptVersion(pluginDir, reviewer.agent);
  const inputsDir = join(root, "inputs");
  const paths = writeReviewInputs(prepared.inputs, 1, inputsDir, {
    mkdirp: (dir) => mkdirSync(dir, { recursive: true }),
    writeFile: (path, content) => writeFileSync(path, content),
  });
  const homeDir = join(root, "home");
  const tmpDir = join(root, "tmp");
  const searchPath = options.searchPath
    .split(delimiter)
    .filter((entry) => isAbsolute(entry))
    .join(delimiter);

  const attempts: Attempt[] = [];
  let budget = options.maxBudgetUsd;
  for (let retry = true; retry && attempts.length < ATTEMPTS; ) {
    for (const dir of [homeDir, tmpDir]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
    }
    const launch = buildLaunch({
      ...credential,
      claudePath: options.claudePath,
      searchPath,
      checkoutDir: prepared.dir,
      inputsDir,
      homeDir,
      pluginDir,
      tmpDir,
      reviewer: reviewer.type,
      model: options.model,
      prompt: reviewerPrompt(prepared.metadata, paths, {
        retry: attempts.length > 0,
      }),
      maxBudgetUsd: budget,
    });
    const ended = await attempt(
      () => runClient({ ...launch, timeoutMs }),
      timeoutMs,
      redact,
      now,
    );
    attempts.push(ended.attempt);
    // The budget is the unit's. An attempt that reported no cost leaves the
    // full cap to the retry, since nothing is known of what it spent.
    const spent = ended.attempt.costUsd;
    // Rounded down, so that no float noise reaches the command line.
    if (spent !== null) budget = Math.floor((budget - spent) * 1e6) / 1e6;
    retry = ended.retry && budget > 0;
  }
  return { attempts, promptVersion: version };
}

async function recordUnit(options: UnitOptions, redact: Redact) {
  const { runId, set, testCase, reviewer, model, repetition } = options;
  // The run starts in the checkout, so a relative path could name a file of it.
  if (!isAbsolute(options.claudePath))
    throw new Error("the model client must be given as an absolute path");
  const key = {
    runId,
    caseId: testCase.id,
    reviewerId: reviewer.id,
    model,
    repetition,
  };
  // Both are found out before the unit costs anything.
  const planned = recordPath(options.resultsDir, key);
  if (existsSync(planned))
    throw new RecordExistsError(`there is already a record at ${planned}`);
  mkdirSync(dirname(planned), { recursive: true });

  const prepared = await prepareCheckout(testCase, {
    run: options.runGit,
    parentDir: options.parentDir,
    overrides: options.overrides,
  });
  try {
    const { attempts, promptVersion } = await review(options, prepared, redact);
    const last = attempts.at(-1) as Attempt;
    const record: UnitRecord = redactAll(
      {
        ...key,
        setId: set.id,
        setHash: set.contentHash,
        status: last.status,
        rawResponse: last.rawResponse,
        reportedModel:
          attempts.flatMap((a) => a.reportedModel ?? []).at(-1) ?? null,
        error: last.error,
        promptVersion,
        ...(options.promptLabel !== undefined && {
          promptLabel: options.promptLabel,
        }),
        ...totals(attempts),
        versions: {
          harness: pkg.version,
          plugin: pluginVersion(reviewer.pluginDir),
          client: options.clientVersion,
        },
        attempts,
      },
      redact,
    );
    const path = writeRecord(options.resultsDir, record);
    const name = [testCase.id, reviewer.id, model, repetition].join(" ");
    options.log?.(
      redact(`${name}: ${record.status}, attempts: ${attempts.length}`),
    );
    return { path, record };
  } finally {
    prepared.remove();
  }
}

/**
 * Throws, with no record written, when the unit already has one or its case
 * cannot be prepared: no model was called, so the unit can be run again.
 */
export async function runUnit(
  options: UnitOptions,
): Promise<{ path: string; record: UnitRecord }> {
  const redact = redactor(options.credential);
  try {
    return await recordUnit(options, redact);
  } catch (error) {
    // Only an error that holds the credential is replaced, so types survive.
    const text = `${messageOf(error)}\n${Bun.inspect(error)}`;
    if (redact(text) === text) throw error;
    throw new Error(redact(messageOf(error)));
  }
}
