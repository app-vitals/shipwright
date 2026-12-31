import { describe, expect, it } from "bun:test";
import { runSubcommand } from "./cli.ts";
import { SKIP_MESSAGE } from "./provider.ts";

const env = { SENTRY_ORG: "o", SENTRY_AUTH_TOKEN: "t" };
const respond = (body: unknown, status = 200) =>
  (async () =>
    new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const argv = (...a: string[]) => ["bun", "cli.ts", ...a];

describe("runSubcommand", () => {
  it("resolve exits 0 when Sentry reports resolved", async () => {
    const r = await runSubcommand(
      argv("resolve", "--issue", "42"),
      env,
      respond({ status: "resolved" }),
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ resolved: true, issue: "42" });
  });

  it("resolve exits 1 when the response status is unresolved", async () => {
    const r = await runSubcommand(
      argv("resolve", "--issue", "42"),
      env,
      respond({ status: "unresolved" }),
    );
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("resolve failed");
  });

  it("resolve exits 1 on an HTTP error", async () => {
    const r = await runSubcommand(
      argv("resolve", "--issue", "42"),
      env,
      respond({}, 500),
    );
    expect(r.code).toBe(1);
  });

  it("detail without --issue exits 2 with usage", async () => {
    const r = await runSubcommand(argv("detail"), env, respond({}));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Usage: cli.ts detail --issue ID");
  });

  it("resolve without --issue exits 2 with usage", async () => {
    const r = await runSubcommand(argv("resolve"), env, respond({}));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Usage: cli.ts resolve --issue ID");
  });

  it("services with empty env exits 2 with SKIP_MESSAGE", async () => {
    const r = await runSubcommand(argv("services"), {}, respond([]));
    expect(r.code).toBe(2);
    expect(r.stderr).toBe(SKIP_MESSAGE);
  });

  it("detail with an issue prints issue and stack trace", async () => {
    const r = await runSubcommand(
      argv("detail", "--issue", "7"),
      env,
      respond({ id: "7", title: "boom" }),
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toHaveProperty("stackTrace");
  });

  it("services prints the mapping input", async () => {
    const r = await runSubcommand(argv("services"), env, respond([]));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([]);
  });
});

describe("runSubcommand quiet", () => {
  const storeEnv = {
    ...env,
    SHIPWRIGHT_TASK_STORE_URL: "http://store.test",
    SHIPWRIGHT_TASK_STORE_TOKEN: "tok",
    SHIPWRIGHT_AGENT_ID: "agent",
  };

  it("needs --repo", async () => {
    const r = await runSubcommand(argv("quiet"), storeEnv, respond({}));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Usage: cli.ts quiet --repo org/repo");
  });

  it("needs the task store", async () => {
    const r = await runSubcommand(
      argv("quiet", "--repo", "acme/api"),
      env,
      respond({}),
    );
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("SHIPWRIGHT_TASK_STORE_URL");
  });

  it("prints the summary", async () => {
    const r = await runSubcommand(
      argv("quiet", "--repo", "acme/api", "--dry-run"),
      storeEnv,
      respond({ findings: [] }),
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ wouldClose: [], closed: [] });
  });

  it("--dry-run lists what would close and writes nothing", async () => {
    const calls: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push(init?.method ?? "GET");
      if (url.origin !== storeEnv.SHIPWRIGHT_TASK_STORE_URL)
        return Response.json(
          init?.method === "PUT"
            ? { status: "resolved" }
            : [{ id: "42", title: "boom", lastSeen: "2020-01-01T00:00:00Z" }],
        );
      if (url.pathname === "/tasks") return Response.json({ tasks: [] });
      const open = url.searchParams.get("status") === "open";
      return Response.json({
        findings: open
          ? [{ fingerprint: "42", status: "open", detail: {} }]
          : [],
      });
    }) as unknown as typeof fetch;

    const r = await runSubcommand(
      argv("quiet", "--repo", "acme/api", "--dry-run"),
      storeEnv,
      fetchFn,
    );
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      wouldClose: ["42"],
      closed: [],
    });
    expect(calls.filter((method) => method !== "GET")).toEqual([]);
  });
});

describe("runSubcommand resolve of a reliability finding", () => {
  it("succeeds with no provider configured and calls none", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls++;
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    const issue = "reliability-eviction_count-api-00000000";
    for (const vars of [{}, env]) {
      const r = await runSubcommand(
        argv("resolve", "--issue", issue),
        vars,
        fetchFn,
      );
      expect(r.code).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ resolved: true, issue });
    }
    expect(calls).toBe(0);
  });
});
