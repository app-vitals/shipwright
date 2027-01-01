/**
 * The judge: one fixed model run, launched as a review is (launch-args.ts) but
 * with no tools at all, in a new empty folder that is deleted afterwards.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { type ClientRunner, spawnClient } from "./client-command.ts";
import { type Credential, redactor } from "./credential.ts";
import { contentHash } from "./hash.ts";
import { buildJudgePrompt } from "./judge-prompt.ts";
import { buildLaunch } from "./launch-args.ts";
import { parseLaunchResponse } from "./launch-response.ts";
import { readPluginCopy, writePluginCopy } from "./plugin-copy.ts";
import { promptFiles } from "./prompt-version.ts";

export const JUDGE_PLUGIN_DIR = join(import.meta.dir, "../judge");
const JUDGE_AGENT = "judge";
const JUDGE_TYPE = "benchmark-judge:judge";
/** A full id and not an alias, so that decisions do not drift under a name. */
export const JUDGE_MODEL = "claude-sonnet-5-6";
/** Raise when how an answer is asked for or read changes. */
const JUDGE_VERSION = "1";
const TIMEOUT_MS = 2 * 60_000;
const MAX_BUDGET_USD = 0.5;

export type Verdict = "yes" | "no";

/** Stored with scores: which judge decided. */
export interface JudgeIdentity {
  version: string;
  /** The model as named to the client. */
  model: string;
  /** Content hash of the judge's definition and of how its prompt is built. */
  promptHash: string;
}

export interface JudgeAnswer {
  decision: Verdict;
  reportedModel: string | null;
  /** The client's estimate, not a bill. */
  costUsd: number | null;
}

export interface Judge {
  identity: JudgeIdentity;
  ask: (prompt: string) => Promise<JudgeAnswer>;
}

export function judgeIdentity(
  model: string = JUDGE_MODEL,
  pluginDir: string = JUDGE_PLUGIN_DIR,
  buildPrompt: typeof buildJudgePrompt = buildJudgePrompt,
): JudgeIdentity {
  // A made-up input, so that a change to the prompt's frame changes the hash.
  const frame = buildPrompt({
    label: { file: "f", lines: { start: 1, end: 1 }, description: "d" },
    finding: { file: "f", line: 1, title: "t", description: "d" },
    diff: "x",
  });
  return {
    version: JUDGE_VERSION,
    model,
    promptHash: contentHash([
      ...promptFiles(pluginDir, JUDGE_AGENT),
      { name: "prompt", bytes: new TextEncoder().encode(frame) },
    ]),
  };
}

export interface JudgeOptions {
  credential: Credential;
  /** Absolute path of the model client. */
  claudePath: string;
  /** PATH of the client. Entries that are not absolute are dropped. */
  searchPath: string;
  model?: string;
  runClient?: ClientRunner;
  /** Where each call's folder is made. */
  parentDir?: string;
  /** How often one question is put before it fails. */
  attempts?: number;
}

/** One call in a folder of its own. Throws when it gives no decision. */
async function callOnce(
  options: JudgeOptions,
  model: string,
  prompt: string,
): Promise<JudgeAnswer> {
  const { runClient = spawnClient, parentDir = tmpdir() } = options;
  const root = realpathSync(mkdtempSync(join(parentDir, "judge-")));
  try {
    const dirs = ["work", "inputs", "home", "tmp"].map((name) => {
      const dir = join(root, name);
      mkdirSync(dir);
      return dir;
    });
    const [checkoutDir, inputsDir, homeDir, tmpDir] = dirs as [
      string,
      string,
      string,
      string,
    ];
    const pluginDir = join(root, "plugin");
    writePluginCopy(readPluginCopy(JUDGE_PLUGIN_DIR), pluginDir);
    const launch = buildLaunch({
      ...options.credential,
      claudePath: options.claudePath,
      searchPath: options.searchPath
        .split(delimiter)
        .filter((entry) => isAbsolute(entry))
        .join(delimiter),
      checkoutDir,
      inputsDir,
      homeDir,
      pluginDir,
      tmpDir,
      reviewer: JUDGE_TYPE,
      model,
      prompt,
      maxBudgetUsd: MAX_BUDGET_USD,
      tools: "",
    });
    const result = await runClient({ ...launch, timeoutMs: TIMEOUT_MS });
    if (result.timedOut) throw new Error("the client timed out");
    const response = parseLaunchResponse(result.stdout);
    if (
      result.exitCode !== 0 ||
      response.isError ||
      response.endedAs !== "success"
    )
      throw new Error(`the run ended with an error (${response.endedAs})`);
    const decision = response.contract?.decision;
    if (decision !== "yes" && decision !== "no")
      throw new Error("the answer holds no yes or no decision");
    return {
      decision,
      reportedModel: response.reportedModel ?? null,
      costUsd: response.costUsd,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function createJudge(options: JudgeOptions): Judge {
  const { model = JUDGE_MODEL, attempts = 2 } = options;
  // The run starts in its own folder, so a relative path could name anything.
  if (!isAbsolute(options.claudePath))
    throw new Error("the model client must be given as an absolute path");
  const redact = redactor(options.credential);
  return {
    identity: judgeIdentity(model),
    async ask(prompt) {
      let reason = "";
      for (let i = 0; i < attempts; i++) {
        try {
          const answer = await callOnce(options, model, prompt);
          const { reportedModel } = answer;
          return {
            ...answer,
            reportedModel: reportedModel && redact(reportedModel),
          };
        } catch (error) {
          // A new error, so that nothing the old one holds is carried on.
          reason = redact(
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      throw new Error(`the judge gave no decision: ${reason}`);
    },
  };
}
