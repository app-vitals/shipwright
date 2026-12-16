/**
 * agent/src/coding/extension.integration.test.ts
 *
 * dispatchLoop start-up claim release, against a real Bun.serve task-store
 * stub. The orchestrator is injected through createCodingExtension's
 * `createOrchestrator` seam. No mock.module(), no global.fetch override.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import type { AgentExtensionContext } from "@app-vitals/agent-runtime/agent-extension";
import { createCodingExtension } from "./extension.ts";

const OLD = new Date(Date.now() - 3_600_000).toISOString();
const orphan = {
  id: "t-orphan",
  status: "in_progress",
  claimedBy: "agent-a",
  claimedAt: OLD,
  heartbeatAt: OLD,
};

let calls: string[] = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      calls.push(`${req.method} ${u.pathname}`);
      if (req.method === "GET" && u.pathname === "/tasks") {
        return Response.json({ tasks: [orphan], nextCursor: null });
      }
      if (req.method === "GET" && u.pathname === "/tasks/t-orphan") {
        return Response.json(orphan);
      }
      if (req.method === "GET") {
        return Response.json({ prs: [], nextCursor: null });
      }
      return Response.json({});
    },
  });
});

afterAll(() => server.stop(true));

const saved = {
  url: process.env.SHIPWRIGHT_TASK_STORE_URL,
  token: process.env.SHIPWRIGHT_TASK_STORE_TOKEN,
};

afterEach(() => {
  for (const [k, v] of [
    ["SHIPWRIGHT_TASK_STORE_URL", saved.url],
    ["SHIPWRIGHT_TASK_STORE_TOKEN", saved.token],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setup(agentId: string) {
  calls = [];
  process.env.SHIPWRIGHT_TASK_STORE_URL = `http://localhost:${server.port}`;
  process.env.SHIPWRIGHT_TASK_STORE_TOKEN = "test-token";
  let dispatches = 0;
  let callsAtFirstDispatch: string[] | undefined;
  const ext = createCodingExtension(
    { config: { shipwright: { agentId } } } as unknown as AgentExtensionContext,
    {
      createOrchestrator: (async () => async () => {
        dispatches++;
        callsAtFirstDispatch ??= [...calls];
      }) as never,
    },
  );
  return {
    ext,
    dispatches: () => dispatches,
    callsAtFirstDispatch: () => callsAtFirstDispatch,
  };
}

describe("createCodingExtension dispatchLoop start-up claim release", () => {
  test("releases the orphan claim before the first orchestrator dispatch", async () => {
    const h = setup("agent-a");
    await h.ext.dispatchLoop?.("loop-cron");
    expect(h.dispatches()).toBe(1);
    expect(h.callsAtFirstDispatch()).toContain("POST /tasks/t-orphan/release");
  });

  test("an empty agentId skips the release and makes no task-store calls", async () => {
    const h = setup("");
    await h.ext.dispatchLoop?.("loop-cron");
    expect(h.dispatches()).toBe(1);
    expect(calls).toEqual([]);
  });
});
