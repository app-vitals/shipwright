import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runRotate } from "./rotate.ts";

const VALUE = "synthetic-new-Value-1122334455";
const ENV = {
  SHIPWRIGHT_TASK_STORE_URL: "https://store.test/",
  SHIPWRIGHT_TASK_STORE_TOKEN: "store-tok",
  SHIPWRIGHT_API_URL: "https://api.test/",
  SHIPWRIGHT_ADMIN_API_KEY: "admin-key",
};
const TASK = {
  id: "leak-a-1",
  status: "pending",
  metadata: {
    leakPatrol: { agentId: "agent/x", envVar: "FOO_KEY", firstSeen: "t" },
  },
};

/** Names the installed platform's env PATCH refuses, from the composed spec. */
const spec = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../../admin/openapi.json"), "utf8"),
) as { paths: Record<string, { patch?: { description?: string } }> };
const REFUSED = [
  ...(
    spec.paths["/agents/{id}/envs"]?.patch?.description?.match(
      /Names managed elsewhere \(([^)]*)\) are refused with 422/,
    )?.[1] ?? ""
  ).matchAll(/`([A-Z0-9_]+)`/g),
].map((m) => m[1] as string);

interface Call {
  url: string;
  method: string;
  auth: string | null;
  body?: string;
}

function harness(
  opts: {
    task?: unknown;
    taskStatus?: number;
    patchStatus?: number;
    releaseStatus?: number;
    envsStatus?: number;
    envs?: unknown;
    prompt?: () => Promise<string>;
  } = {},
) {
  const calls: Call[] = [];
  const logs: string[] = [];
  let prompts = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method,
      auth: headers.get("authorization"),
      body: init?.body as string | undefined,
    });
    let status = 200;
    let json: unknown = {};
    if (method === "GET" && url.endsWith("/envs")) {
      status = opts.envsStatus ?? 200;
      json = opts.envs ?? { env: { FOO_KEY: "***" }, secretKeys: ["FOO_KEY"] };
    } else if (method === "GET") {
      status = opts.taskStatus ?? 200;
      json = opts.task ?? TASK;
    } else if (url.endsWith("/envs")) status = opts.patchStatus ?? 200;
    else status = opts.releaseStatus ?? 200;
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  const run = (
    argv: string[] = ["leak-a-1"],
    env: Record<string, string> = ENV,
  ) =>
    runRotate({
      argv,
      env,
      fetchFn,
      prompt:
        opts.prompt ??
        (async () => {
          prompts++;
          return VALUE;
        }),
      log: (m) => logs.push(m),
    });
  return { calls, logs, run, prompts: () => prompts };
}

async function err(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected rejection");
}

describe("runRotate", () => {
  it("updates only the leaked key with exact URL, auth and body", async () => {
    const h = harness();
    await h.run();
    const patch = h.calls.find((c) => c.method === "PATCH");
    expect(patch?.url).toBe("https://api.test/agents/agent%2Fx/envs");
    expect(patch?.auth).toBe("Bearer admin-key");
    expect(JSON.parse(patch?.body ?? "")).toEqual({
      env: { FOO_KEY: VALUE },
      secretKeys: ["FOO_KEY"],
    });
  });

  it("releases the task after the PATCH", async () => {
    const h = harness();
    await h.run();
    const seq = h.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`);
    expect(seq).toEqual([
      "GET /tasks/leak-a-1",
      "GET /agents/agent%2Fx/envs",
      "PATCH /agents/agent%2Fx/envs",
      "POST /tasks/leak-a-1/release",
    ]);
    expect(h.calls[1].auth).toBe("Bearer admin-key");
    expect(h.calls[3].auth).toBe("Bearer store-tok");
    expect(h.logs.join("\n")).toContain("agent/x");
    expect(h.logs.join("\n")).toContain("FOO_KEY");
  });

  it("leaves the task open when the PATCH fails", async () => {
    const h = harness({ patchStatus: 500 });
    const m = await err(h.run());
    expect(m).toBe("PATCH /agents/agent%2Fx/envs -> 500");
    expect(h.calls.some((c) => c.url.endsWith("/release"))).toBe(false);
  });

  it("reports rotated-but-not-released when release fails", async () => {
    const h = harness({ releaseStatus: 502 });
    const m = await err(h.run());
    expect(m).toContain("WAS rotated");
    expect(m).toContain("502");
  });

  it("rejects extra argv without prompting or fetching or echoing it", async () => {
    for (const argv of [
      ["leak-a-1", "--value", "sekret-arg"],
      ["leak-a-1", "FOO_KEY=sekret-arg"],
      ["leak-a-1", "sekret-arg"],
      ["--value=sekret-arg"],
      ["-x"],
    ]) {
      const h = harness();
      const m = await err(h.run(argv));
      expect(m).not.toContain("sekret-arg");
      expect(m).not.toContain("-x");
      expect(h.prompts()).toBe(0);
      expect(h.calls).toHaveLength(0);
    }
  });

  it("errors on missing task id", async () => {
    const h = harness();
    expect(await err(h.run([]))).toContain("task-id");
    expect(h.calls).toHaveLength(0);
  });

  it("errors on missing admin key", async () => {
    const h = harness();
    const { SHIPWRIGHT_ADMIN_API_KEY: _, ...env } = ENV;
    expect(await err(h.run(["leak-a-1"], env))).toContain(
      "SHIPWRIGHT_ADMIN_API_KEY",
    );
    expect(h.calls).toHaveLength(0);
  });

  it("errors on other missing env", async () => {
    const h = harness();
    const { SHIPWRIGHT_API_URL: _, ...env } = ENV;
    expect(await err(h.run(["leak-a-1"], env))).toContain("SHIPWRIGHT_API_URL");
  });

  it("errors on unknown task", async () => {
    const h = harness({ taskStatus: 404 });
    expect(await err(h.run())).toContain("not found");
    expect(h.prompts()).toBe(0);
  });

  it("errors on task without leakPatrol metadata", async () => {
    for (const task of [
      { id: "x", metadata: null },
      { id: "x", metadata: { leakPatrol: { agentId: "a" } } },
      { id: "x", metadata: { leakPatrol: { agentId: 1, envVar: "K" } } },
    ]) {
      const h = harness({ task });
      expect(await err(h.run())).toContain("leakPatrol");
      expect(h.prompts()).toBe(0);
      expect(h.calls).toHaveLength(1);
    }
  });

  it("errors on empty value without calling PATCH", async () => {
    const h = harness({ prompt: async () => "  " });
    expect(await err(h.run())).toContain("empty");
    expect(h.calls.some((c) => c.method === "PATCH")).toBe(false);
  });

  it("refuses a name the agent does not hold as an env var", async () => {
    for (const envs of [
      { env: {} },
      { env: { OTHER_KEY: "***" }, secretKeys: ["FOO_KEY"] },
      { env: Object.create({ FOO_KEY: "***" }) },
      {},
    ]) {
      const h = harness({ envs });
      const m = await err(h.run());
      expect(m).toContain("not held as an env var");
      expect(m).toContain("would override the secret");
      expect(m).toContain("Connections tab");
      expect(m).toContain("Settings > Secrets");
      expect(m).toContain("Model sign-in");
      expect(m).toContain("deployment");
      expect(h.prompts()).toBe(0);
      expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
    }
  });

  it("refuses every name the platform manages, before prompting", async () => {
    expect(REFUSED).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(REFUSED).toContain("GH_TOKEN");
    for (const envVar of REFUSED) {
      const leakPatrol = { ...TASK.metadata.leakPatrol, envVar };
      const h = harness({
        task: { ...TASK, metadata: { leakPatrol } },
        envs: { env: { [envVar]: "***" }, secretKeys: [envVar] },
        patchStatus: 422,
      });
      const m = await err(h.run());
      expect(m).toContain(`${envVar} is managed by the platform`);
      expect(m).toContain("nothing was changed");
      expect(h.prompts()).toBe(0);
      expect(h.calls.map((c) => c.method)).toEqual(["GET"]);
    }
  });

  it("refuses a task marked as a secret, even if an env var has the name", async () => {
    const leakPatrol = { ...TASK.metadata.leakPatrol, exposed: true };
    const h = harness({ task: { ...TASK, metadata: { leakPatrol } } });
    const m = await err(h.run());
    expect(m).toContain("would override the secret");
    expect(h.prompts()).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  it("errors with the status when the envs cannot be read", async () => {
    const h = harness({ envsStatus: 403 });
    expect(await err(h.run())).toBe("GET /agents/agent%2Fx/envs -> 403");
    expect(h.prompts()).toBe(0);
    expect(h.calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  it("never leaks the value into logs, errors or store calls", async () => {
    for (const o of [{}, { patchStatus: 500 }, { releaseStatus: 500 }]) {
      const h = harness(o);
      let m = "";
      try {
        await h.run();
      } catch (e) {
        m = (e as Error).message;
      }
      expect(m).not.toContain(VALUE);
      expect(h.logs.join("\n")).not.toContain(VALUE);
      for (const c of h.calls) {
        if (c.url.startsWith("https://store.test")) {
          expect(c.url + (c.body ?? "")).not.toContain(VALUE);
        }
      }
    }
  });
});
