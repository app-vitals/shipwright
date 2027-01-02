/**
 * Smoke coverage for the MCP `instructions` each kind of connection receives at
 * initialize: the approved overview text for the tools that connection is
 * served, naming no tool it does not have.
 */

import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApp } from "./index.ts";
import { deriveSigningKey, signAccessToken } from "./oauth/index.ts";
import { fakeChatClient, rpc } from "./testing.ts";

const CORE = `Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.

2. Agent operations: how work is going and how to improve it.`;

const READ_LINES = `- Progress: sessions_list, session_get, tasks_list, task_get, prs_list, pr_get.
- Blocked or stuck: blocked_overview.
- Metrics and outcomes: metrics_catalog, metric_get, perfect_pr, review_findings, adherence_trend, adherence_explain, adherence_skipped, adherence_run.`;

const STEP_LINES = `- Patrol tasks waiting for a person are handled by the system-cron-triage step.
- Learnings are captured by the learn and learn-dream steps.`;

const ASK =
  "To have a step run, ask an agent with chat_agents_list, chat_send and chat_wait.";
const NO_CHAT =
  "This connection cannot message agents, so a person asks an agent to run a step.";

const VARIANTS = {
  full: { length: 1013, text: [CORE, READ_LINES, STEP_LINES, ASK].join("\n") },
  readOnly: {
    length: 1012,
    text: [CORE, READ_LINES, STEP_LINES, NO_CHAT].join("\n"),
  },
  chatOnly: {
    length: 790,
    text: [
      CORE,
      "- Progress, blocks and outcomes: ask an agent.",
      STEP_LINES,
      ASK,
    ].join("\n"),
  },
  noTools: { length: 742, text: [CORE, STEP_LINES, NO_CHAT].join("\n") },
};

interface Served {
  instructions: string | undefined;
  tools: string[];
}

const TOKEN = "service-fixture-token";
const ISSUER = "https://mcp.example.test";
const signingKey = deriveSigningKey({
  SHIPWRIGHT_MCP_SERVER_SIGNING_KEY: "k".repeat(32),
});

const app = createApp({
  token: TOKEN,
  chat: fakeChatClient().chat,
  oauth: {
    publicUrl: ISSUER,
    signingKey,
    memberSignIn: true,
  },
});

const userToken = (admin: boolean, chat: boolean) =>
  signAccessToken(signingKey, {
    sub: "u1",
    email: "a@example.com",
    aud: `${ISSUER}/mcp`,
    admin,
    chat,
  });

async function overHttp(bearer: string): Promise<Served> {
  const headers = { authorization: `Bearer ${bearer}` };
  const call = async (method: string, params: unknown) => {
    const res = await rpc(app, 1, method, params, headers);
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: Record<string, unknown> }).result;
  };
  const init = await call("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "0.0.0" },
  });
  const list = await call("tools/list", {});
  return {
    instructions: init.instructions as string | undefined,
    tools: (list.tools as { name: string }[]).map((t) => t.name),
  };
}

/** The real stdio entry point, with chat configured. */
async function overStdio(): Promise<Served> {
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./serve.ts", import.meta.url))],
      env: {
        PATH: process.env.PATH ?? "",
        SHIPWRIGHT_MCP_SERVER_ADMIN_URL: "http://admin.test",
        SHIPWRIGHT_MCP_SERVER_CHAT_KEY: "chat-key",
      },
    }),
  );
  try {
    const { tools } = await client.listTools();
    return {
      instructions: client.getInstructions(),
      tools: tools.map((t) => t.name),
    };
  } finally {
    await client.close();
  }
}

const KINDS: [string, () => Promise<Served>, keyof typeof VARIANTS][] = [
  ["read and chat", () => overHttp(userToken(true, true)), "full"],
  ["service token", () => overHttp(TOKEN), "readOnly"],
  ["stdio", overStdio, "readOnly"],
  [
    "signed in without the chat grant",
    () => overHttp(userToken(true, false)),
    "readOnly",
  ],
  ["chat only", () => overHttp(userToken(false, true)), "chatOnly"],
  ["no tools", () => overHttp(userToken(false, false)), "noTools"],
];

describe("MCP server instructions per connection", () => {
  for (const [kind, connect, variant] of KINDS) {
    it(`${kind}: sends the ${variant} text, naming only listed tools`, async () => {
      const { instructions = "", tools } = await connect();

      // Every snake_case word in the text is a tool name.
      const named = instructions.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? [];
      expect(named.filter((n) => !tools.includes(n))).toEqual([]);
      expect(instructions.length).toBeLessThan(2048);
      expect(instructions).toBe(VARIANTS[variant].text);
      expect(instructions.length).toBe(VARIANTS[variant].length);
    });
  }
});
