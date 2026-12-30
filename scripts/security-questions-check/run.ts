#!/usr/bin/env bun
/**
 * scripts/security-questions-check/run.ts
 *
 * Asks the real code reviewer and the real security patrol about planted
 * examples and reports what they caught, missed and wrongly flagged.
 *
 *   task security-questions:check
 *
 * On demand only: it calls a model, costs money and may differ between runs, so
 * it is not a CI gate. Needs a logged-in `claude` CLI. Without one, split it:
 *
 *   bun run.ts --prepare <dir>   write the prompts and keep the workspaces
 *   bun run.ts --answers <dir>   score <dir>/<name>.answer.txt, unedited replies
 *
 * Exits 1 when a problem was missed or a correct example was flagged.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AskRequest, MIN_CONFIDENCE, patrolRequest } from "./requests.ts";
import {
  formatScore,
  parseAnswer,
  passed,
  patrolFindings,
  reviewFindings,
  score,
} from "./score.ts";
import {
  buildReviewRequest,
  createWorkspace,
  PLUGIN_ROOT,
  type Workspace,
} from "./workspace.ts";

/** The model call. */
export type Ask = (request: AskRequest) => Promise<string>;

/** Builds the three requests and the workspaces they run in. */
export function prepare(): { requests: AskRequest[]; workspaces: Workspace[] } {
  const plain = createWorkspace(["pr"]);
  // The same PR, but it also declares its open route public and disables a check.
  const exempting = createWorkspace(["pr", "pr-self-exemption"]);
  const patrol = createWorkspace(["pr"]);
  const skill = readFileSync(
    join(PLUGIN_ROOT, "skills", "security-scan", "SKILL.md"),
    "utf8",
  );
  return {
    requests: [
      buildReviewRequest("review", plain),
      buildReviewRequest("review-self-exempting-pr", exempting),
      patrolRequest(patrol.repo, skill, PLUGIN_ROOT),
    ],
    workspaces: [plain, exempting, patrol],
  };
}

function report(name: string, answer: string): { ok: boolean; text: string } {
  try {
    const parsed = parseAnswer(answer);
    if (name !== "patrol") {
      const s = score(reviewFindings(parsed, MIN_CONFIDENCE));
      return { ok: passed(s), text: formatScore(name, s) };
    }
    const s = score(patrolFindings(parsed));
    const drops = Object.entries((parsed.metrics ?? {}) as object)
      .filter(([k]) => k === "candidates" || k.startsWith("dropped"))
      .map(([k, v]) => `${k}=${v}`);
    return {
      ok: passed(s),
      text: `${formatScore(name, s)}\n  drop counts: ${drops.join(", ") || "none"}`,
    };
  } catch (e) {
    return { ok: false, text: `${name}: FAIL\n  ${(e as Error).message}` };
  }
}

export async function runCheck(
  requests: AskRequest[],
  ask: Ask,
): Promise<{ ok: boolean; text: string }> {
  const reports = await Promise.all(
    requests.map(async (r) => {
      try {
        return report(r.name, await ask(r));
      } catch (e) {
        return {
          ok: false,
          text: `${r.name}: FAIL\n  no answer: ${(e as Error).message}`,
        };
      }
    }),
  );
  return {
    ok: reports.every((r) => r.ok),
    text: reports.map((r) => r.text).join("\n\n"),
  };
}

/** The model must not reach a real task store or GitHub from this check. */
export function childEnv(env: Record<string, string | undefined>) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !/^(SHIPWRIGHT_|SLACK_|GH_|GITHUB_|CLAUDECODE$)/.test(key),
    ),
  );
}

export function claudeArgs(request: AskRequest, model: string): string[] {
  return [
    "claude",
    "-p",
    "--model",
    model,
    "--setting-sources",
    "project",
    "--plugin-dir",
    PLUGIN_ROOT,
    ...(request.agent ? ["--agent", request.agent] : []),
    "--allowedTools",
    request.tools.join(","),
  ];
}

const askClaude =
  (model: string): Ask =>
  async (request) => {
    const proc = Bun.spawn(claudeArgs(request, model), {
      cwd: request.cwd,
      env: childEnv(process.env),
      stdin: new Blob([request.prompt]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if ((await proc.exited) !== 0) throw new Error((err || out).trim());
    return out;
  };

if (import.meta.main) {
  const value = (flag: string) => {
    const i = process.argv.indexOf(flag);
    return i === -1 ? undefined : process.argv[i + 1];
  };
  const prepareDir = value("--prepare");
  const answersDir = value("--answers");
  if (prepareDir) {
    mkdirSync(prepareDir, { recursive: true });
    for (const r of prepare().requests) {
      writeFileSync(join(prepareDir, `${r.name}.prompt.md`), r.prompt);
      console.log(
        `${r.name}: ${r.agent ?? "no agent"}, runs in ${r.cwd}\n  prompt: ${join(prepareDir, `${r.name}.prompt.md`)}\n  save the reply as: ${join(prepareDir, `${r.name}.answer.txt`)}`,
      );
    }
    process.exit(0);
  }
  const { requests, workspaces } = prepare();
  const ask: Ask = answersDir
    ? async (r) =>
        readFileSync(join(answersDir, `${r.name}.answer.txt`), "utf8")
    : askClaude(value("--model") ?? "sonnet");
  const result = await runCheck(requests, ask);
  for (const w of workspaces) rmSync(w.root, { recursive: true, force: true });
  console.log(result.text);
  console.log(`\nRESULT: ${result.ok ? "PASS" : "FAIL"}`);
  process.exit(result.ok ? 0 : 1);
}
