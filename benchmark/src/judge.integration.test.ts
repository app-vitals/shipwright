/** The headless judge with a recorded double in place of the model client. */
import { afterAll, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import type { ClientCommand, ClientResult } from "./client-command.ts";
import {
  createJudge,
  JUDGE_PLUGIN_DIR,
  type JudgeOptions,
  judgeIdentity,
} from "./judge.ts";
import { buildJudgePrompt } from "./judge-prompt.ts";
import { tempDir } from "./test-plugin.ts";

const SECRET = "made-up-judge-token";
const parentDir = realpathSync(tempDir());
afterAll(() => rmSync(parentDir, { recursive: true, force: true }));

export const stream = (answer: string, extra: object = {}) =>
  [
    { type: "system", subtype: "init", model: "model-reported" },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: answer,
      total_cost_usd: 0.01,
      usage: { input_tokens: 1, output_tokens: 1 },
      ...extra,
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n");

const ok = (stdout: string): ClientResult => ({
  exitCode: 0,
  stdout,
  stderr: "",
  timedOut: false,
});

function judgeWith(
  answers: ClientResult[],
  seen: ClientCommand[] = [],
  extra: Partial<JudgeOptions> = {},
) {
  return createJudge({
    credential: { oauthToken: SECRET },
    claudePath: "/opt/tools/claude",
    searchPath: "/usr/bin:relative",
    model: "model-a",
    parentDir,
    runClient: async (command) => {
      seen.push(command);
      // The folders are there while the client runs.
      expect(existsSync(command.cwd)).toBe(true);
      expect(readdirSync(command.cwd)).toEqual([]);
      return answers.shift() as ClientResult;
    },
    ...extra,
  });
}

describe("createJudge", () => {
  it("runs the judge isolated: no tools, a clean folder, credential in env only", async () => {
    const seen: ClientCommand[] = [];
    const judge = judgeWith([ok(stream('{"decision":"yes"}'))], seen);
    const answer = await judge.ask("the prompt");

    expect(answer).toEqual({
      decision: "yes",
      reportedModel: "model-reported",
      costUsd: 0.01,
    });
    const [{ argv, env, cwd }] = seen as [ClientCommand];
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--agent") + 1]).toBe("benchmark-judge:judge");
    expect(argv[argv.indexOf("--model") + 1]).toBe("model-a");
    expect(argv).toContain("--restricted");
    expect(argv.join(" ")).not.toContain(SECRET);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SECRET);
    expect(env.PATH).toBe("/usr/bin");
    expect(cwd.startsWith(parentDir)).toBe(true);
    expect(env.HOME?.startsWith(parentDir)).toBe(true);
    expect(readdirSync(parentDir)).toEqual([]);
  });

  it("reads a fenced answer", async () => {
    const judge = judgeWith([
      ok(stream('```json\n{"decision":"no"}\n```\nBecause.')),
    ]);
    expect((await judge.ask("p")).decision).toBe("no");
  });

  it("retries once, then fails", async () => {
    const seen: ClientCommand[] = [];
    const bad = ok(stream('{"decision":"maybe"}'));
    const judge = judgeWith([bad, ok(stream('{"decision":"yes"}'))], seen);
    expect((await judge.ask("p")).decision).toBe("yes");
    expect(seen).toHaveLength(2);

    const failing = judgeWith([bad, bad]);
    await expect(failing.ask("p")).rejects.toThrow(
      "the judge gave no decision",
    );
  });

  it("calls once when told to", async () => {
    const seen: ClientCommand[] = [];
    const judge = judgeWith([ok("nothing")], seen, { attempts: 1 });
    await expect(judge.ask("p")).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it("keeps the credential out of errors", async () => {
    const judge = createJudge({
      credential: { oauthToken: SECRET },
      claudePath: "/opt/tools/claude",
      searchPath: "/usr/bin",
      model: "model-a",
      parentDir,
      runClient: async () => {
        throw new Error(`spawn failed with ${SECRET}`);
      },
    });
    const error = (await judge.ask("p").catch((e) => e)) as Error;
    expect(Bun.inspect(error)).not.toContain(SECRET);
    expect(readdirSync(parentDir)).toEqual([]);
  });

  it("refuses an answer of a run that ended in an error", async () => {
    const failed = ok(stream('{"decision":"yes"}', { is_error: true }));
    const judge = judgeWith([failed, failed]);
    await expect(judge.ask("p")).rejects.toThrow();
  });
});

describe("judgeIdentity", () => {
  it("changes its prompt hash with the judge's definition", () => {
    const dir = tempDir();
    try {
      const copy = join(dir, "judge");
      cpSync(JUDGE_PLUGIN_DIR, copy, { recursive: true });
      const { promptHash } = judgeIdentity("model-a");
      expect(judgeIdentity("model-a", copy).promptHash).toBe(promptHash);
      appendFileSync(join(copy, "agents/judge.md"), "Another rule.\n");
      expect(judgeIdentity("model-a", copy).promptHash).not.toBe(promptHash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changes its prompt hash with the frame of the prompt", () => {
    const changed = judgeIdentity(
      "model-a",
      JUDGE_PLUGIN_DIR,
      (input) => `${buildJudgePrompt(input)}\nAnother line.`,
    );
    expect(changed.promptHash).not.toBe(judgeIdentity("model-a").promptHash);
  });
});
