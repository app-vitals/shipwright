/** The manual judge check with a double: real fixture and git, no model. */
import { describe, expect, it } from "bun:test";
import type { ClientCommand, ClientResult } from "./client-command.ts";
import { judgeCheckCommand } from "./judge-check.ts";

const SECRET = "made-up-check-token";

async function check(answer: string, env: Record<string, string> = {}) {
  const calls: ClientCommand[] = [];
  const lines: string[] = [];
  const code = await judgeCheckCommand([], {
    env: {
      PATH: process.env.PATH,
      SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: SECRET,
      ...env,
    },
    claudePath: "/opt/tools/claude",
    runClient: async (command): Promise<ClientResult> => {
      calls.push(command);
      const stdout = [
        { type: "system", subtype: "init", model: "model-reported" },
        {
          type: "result",
          subtype: "success",
          result: answer,
          total_cost_usd: 0,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n");
      return { exitCode: 0, stdout, stderr: "", timedOut: false };
    },
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { code, lines, calls };
}

describe("benchmark:judge-check", () => {
  it("makes one judge call on the fixture and prints only pass", async () => {
    const { code, lines, calls } = await check('{"decision":"yes"}');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv[2]).toContain("src/price.ts");
    expect(calls[0]?.argv[2]).toContain("i <= items.length");
    expect(lines).toEqual(["pass"]);
    expect(code).toBe(0);
  });

  it("prints only fail on a wrong or unreadable answer, without retrying", async () => {
    for (const answer of ['{"decision":"no"}', "nonsense"]) {
      const { code, lines, calls } = await check(answer);
      expect(calls).toHaveLength(1);
      expect(lines).toEqual(["fail"]);
      expect(code).toBe(1);
    }
  });

  it("prints only fail with no credential, and calls nothing", async () => {
    const { lines, calls } = await check('{"decision":"yes"}', {
      SHIPWRIGHT_BENCHMARK_OAUTH_TOKEN: "",
    });
    expect(calls).toHaveLength(0);
    expect(lines).toEqual(["fail"]);
  });
});
