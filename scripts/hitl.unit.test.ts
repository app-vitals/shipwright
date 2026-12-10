/**
 * scripts/hitl.unit.test.ts
 * Unit tests for the pure logic in scripts/hitl.ts — command selection,
 * task-store response parsing, workspace-provisioning idempotency planning,
 * and the env built for the spawned Claude process. Everything with a real
 * I/O boundary (fs, fetch, Bun.spawn) is exercised through injected doubles
 * or by construction, never mocked globally.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PatchStateSnapshot } from "../agent/src/coding/patch-outcome-check.ts";
import {
  buildClaudeSpawnEnv,
  buildHitlConfig,
  buildTaskCommand,
  buildTeeConsoleMethod,
  computeProvisionPlan,
  createAppendLineSink,
  createTeeWriter,
  ensureHitlAgent,
  HITL_ALLOWED_TOOLS,
  installLogFileTee,
  parseAdminSessionCookie,
  parseCreatedAgentId,
  parseHitlAuthors,
  parseHitlRepos,
  parseTasksResponse,
  runWithPatchOutcomeCheck,
  type Task,
} from "./hitl.ts";
import type { LogFileTeeTarget } from "./hitl-log-file-tee-target.ts";

/**
 * Injected fetch double for ensureHitlAgent()'s admin-API calls. Each entry
 * matches on {method, path suffix} and returns a canned Response — no real
 * network calls, per the repo's isolation contract.
 */
type Route = {
  method: string;
  match: (url: string) => boolean;
  respond: () => Response;
};

function makeFetchDouble(routes: Route[]): typeof fetch {
  const calls: Array<{ method: string; url: string; body?: string }> = [];
  const fetchDouble = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url, body: init?.body as string | undefined });
    const route = routes.find((r) => r.method === method && r.match(url));
    if (!route) {
      throw new Error(`no route matched ${method} ${url}`);
    }
    return route.respond();
  }) as typeof fetch;
  (fetchDouble as unknown as { calls: typeof calls }).calls = calls;
  return fetchDouble;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A 302 with the given Location (and optionally a Set-Cookie) — the shape both admin-UI routes return. */
function redirect(location: string, setCookie?: string): Response {
  const headers: Record<string, string> = { Location: location };
  if (setCookie) headers["Set-Cookie"] = setCookie;
  return new Response(null, { status: 302, headers });
}

/**
 * GET /admin/dev-login → 302 + admin session cookie. The hitl agent's create
 * path mints a session here because POST /admin/agents is session-gated
 * (there is no POST /agents JSON API anymore — ABF-3.2).
 */
function devLoginRoute(
  setCookie = "admin_session=dev-sess; Path=/; HttpOnly",
): Route {
  return {
    method: "GET",
    match: (url) => url.endsWith("/admin/dev-login"),
    respond: () => redirect("/admin/agents", setCookie),
  };
}

/** POST /admin/agents (the HTML create form) → 302 to the created agent's detail page. */
function createFormRoute(location: string): Route {
  return {
    method: "POST",
    match: (url) => url.endsWith("/admin/agents"),
    respond: () => redirect(location),
  };
}

describe("buildTaskCommand", () => {
  test("routes hitl tasks to /shipwright:hitl", () => {
    expect(buildTaskCommand({ id: "HTC-1.1", hitl: true })).toBe(
      "/shipwright:hitl HTC-1.1",
    );
  });

  test("routes non-hitl tasks to /shipwright:dev-task", () => {
    expect(buildTaskCommand({ id: "PV-1.2", hitl: false })).toBe(
      "/shipwright:dev-task PV-1.2",
    );
  });

  test("treats a missing hitl field as non-hitl", () => {
    expect(buildTaskCommand({ id: "PV-1.2" })).toBe(
      "/shipwright:dev-task PV-1.2",
    );
  });
});

describe("parseTasksResponse", () => {
  test("returns the tasks array when present", () => {
    const tasks: Task[] = [
      { id: "PV-1.2", title: "Do the thing", status: "pending" },
    ];
    expect(parseTasksResponse({ tasks })).toEqual(tasks);
  });

  test("returns [] when tasks is missing", () => {
    expect(parseTasksResponse({})).toEqual([]);
  });

  test("returns [] when tasks is not an array", () => {
    expect(parseTasksResponse({ tasks: "nope" })).toEqual([]);
  });

  test("returns [] for null", () => {
    expect(parseTasksResponse(null)).toEqual([]);
  });

  test("returns [] for a non-object", () => {
    expect(parseTasksResponse("not json")).toEqual([]);
  });
});

describe("computeProvisionPlan", () => {
  test("reports all dirs missing and CLAUDE.md needed on a fresh workspace", () => {
    const plan = computeProvisionPlan(
      ["/ws", "/ws/repos", "/ws/worktrees"],
      "/ws/CLAUDE.md",
      () => false,
    );
    expect(plan.missingDirs).toEqual(["/ws", "/ws/repos", "/ws/worktrees"]);
    expect(plan.needsClaudeMd).toBe(true);
  });

  test("reports nothing missing when everything already exists", () => {
    const plan = computeProvisionPlan(
      ["/ws", "/ws/repos"],
      "/ws/CLAUDE.md",
      () => true,
    );
    expect(plan.missingDirs).toEqual([]);
    expect(plan.needsClaudeMd).toBe(false);
  });

  test("reports only the dirs that don't yet exist", () => {
    const existing = new Set(["/ws"]);
    const plan = computeProvisionPlan(
      ["/ws", "/ws/repos", "/ws/worktrees"],
      "/ws/CLAUDE.md",
      (path) => existing.has(path),
    );
    expect(plan.missingDirs).toEqual(["/ws/repos", "/ws/worktrees"]);
    expect(plan.needsClaudeMd).toBe(true);
  });

  test("CLAUDE.md need is independent of dir existence", () => {
    const plan = computeProvisionPlan(
      ["/ws"],
      "/ws/CLAUDE.md",
      (path) => path === "/ws",
    );
    expect(plan.missingDirs).toEqual([]);
    expect(plan.needsClaudeMd).toBe(true);
  });
});

describe("HITL_ALLOWED_TOOLS", () => {
  test("includes FLOOR_TOOLS and web access", () => {
    for (const t of [
      "Read",
      "Write",
      "Edit",
      "Glob",
      "Grep",
      "TodoWrite",
      "Skill",
      "WebSearch",
      "WebFetch",
    ]) {
      expect(HITL_ALLOWED_TOOLS).toContain(t);
    }
  });

  test("excludes Bash and Agent", () => {
    expect(HITL_ALLOWED_TOOLS).not.toContain("Bash");
    expect(HITL_ALLOWED_TOOLS).not.toContain("Agent");
  });

  test("contains no duplicates", () => {
    expect(HITL_ALLOWED_TOOLS.length).toBe(new Set(HITL_ALLOWED_TOOLS).size);
  });
});

describe("buildClaudeSpawnEnv", () => {
  test("overlays task-store and workspace dir vars onto the base env", () => {
    const base = { PATH: "/usr/bin", SOME_OTHER_VAR: "keep-me" };
    const env = buildClaudeSpawnEnv(base);

    expect(env.PATH).toBe("/usr/bin");
    expect(env.SOME_OTHER_VAR).toBe("keep-me");
    expect(env.SHIPWRIGHT_TASK_STORE_URL).toMatch(/^http:\/\//);
    expect(typeof env.SHIPWRIGHT_TASK_STORE_TOKEN).toBe("string");
    expect(typeof env.SHIPWRIGHT_REPO_DIR).toBe("string");
    expect(typeof env.SHIPWRIGHT_WORKTREE_DIR).toBe("string");
  });

  test("does not mutate the base env object", () => {
    const base = { PATH: "/usr/bin" };
    buildClaudeSpawnEnv(base);
    expect(Object.keys(base)).toEqual(["PATH"]);
  });
});

describe("parseHitlRepos", () => {
  test("returns [] for undefined", () => {
    expect(parseHitlRepos(undefined)).toEqual([]);
  });

  test("returns [] for an empty string", () => {
    expect(parseHitlRepos("")).toEqual([]);
  });

  test("splits a comma-separated list and trims whitespace", () => {
    expect(parseHitlRepos("org/a, org/b ,org/c")).toEqual([
      "org/a",
      "org/b",
      "org/c",
    ]);
  });

  test("drops empty entries from stray commas", () => {
    expect(parseHitlRepos("org/a,,org/b,")).toEqual(["org/a", "org/b"]);
  });

  test("returns a single-entry list for a value with no commas", () => {
    expect(parseHitlRepos("org/solo")).toEqual(["org/solo"]);
  });
});

describe("buildHitlConfig — logFilePath", () => {
  const REPO_ROOT = "/repo";
  const HOME = "/home/dev";

  test("defaults logFilePath under hitlHome", () => {
    const c = buildHitlConfig({}, HOME, REPO_ROOT);
    expect(c.logFilePath).toBe(join(HOME, ".shipwright", "hitl.log"));
  });

  test("SHIPWRIGHT_HITL_LOG_FILE overrides the default", () => {
    const c = buildHitlConfig(
      { SHIPWRIGHT_HITL_LOG_FILE: "/custom/path/hitl.log" },
      HOME,
      REPO_ROOT,
    );
    expect(c.logFilePath).toBe("/custom/path/hitl.log");
  });
});

describe("createTeeWriter", () => {
  test("calls both original and appendLine with a Buffer chunk, and passes through original's return value", () => {
    const originalCalls: unknown[][] = [];
    const appendLineCalls: string[] = [];
    const original = (...args: unknown[]) => {
      originalCalls.push(args);
      return true;
    };
    const appendLine = (line: string) => {
      appendLineCalls.push(line);
    };

    const tee = createTeeWriter(original, appendLine);
    const result = tee(Buffer.from("hello from buffer\n"));

    expect(result).toBe(true);
    expect(originalCalls).toHaveLength(1);
    expect(appendLineCalls).toEqual(["hello from buffer\n"]);
  });

  test("calls both original and appendLine with a string chunk, and passes through original's return value", () => {
    const originalCalls: unknown[][] = [];
    const appendLineCalls: string[] = [];
    const original = (...args: unknown[]) => {
      originalCalls.push(args);
      return false;
    };
    const appendLine = (line: string) => {
      appendLineCalls.push(line);
    };

    const tee = createTeeWriter(original, appendLine);
    const result = tee("plain string chunk\n");

    expect(result).toBe(false);
    expect(originalCalls).toHaveLength(1);
    expect(appendLineCalls).toEqual(["plain string chunk\n"]);
  });
});

describe("buildTeeConsoleMethod", () => {
  test("calls the original console method, then appendLine with the util.format()-rendered args", () => {
    const originalCalls: unknown[][] = [];
    const appendLineCalls: string[] = [];

    const method = buildTeeConsoleMethod(
      (...args: unknown[]) => {
        originalCalls.push(args);
      },
      (line) => appendLineCalls.push(line),
    );

    method("hello", 42, { foo: "bar" });

    expect(originalCalls).toEqual([["hello", 42, { foo: "bar" }]]);
    expect(appendLineCalls).toHaveLength(1);
    expect(appendLineCalls[0]).toContain("hello");
    expect(appendLineCalls[0]).toContain("42");
    expect(appendLineCalls[0].endsWith("\n")).toBe(true);
  });

  test("preserves terminal output even when appendLine throws", () => {
    const originalCalls: unknown[][] = [];
    const method = buildTeeConsoleMethod(
      (...args: unknown[]) => {
        originalCalls.push(args);
      },
      () => {
        throw new Error("sink unavailable");
      },
    );

    expect(() => method("still logs to terminal first")).toThrow(
      "sink unavailable",
    );
    expect(originalCalls).toHaveLength(1);
  });
});

/**
 * Builds a fake LogFileTeeTarget backed by plain in-memory state instead of
 * real process.stdout/stderr/console — lets installLogFileTee()'s guard and
 * wrapping/assignment sequencing be exercised in-process, without any of the
 * global-patching risk that requires hitl.integration.test.ts's subprocess
 * fixture for the *real* target.
 */
function makeFakeLogFileTeeTarget(): LogFileTeeTarget & {
  state: {
    streams: Record<"stdout" | "stderr", (...args: unknown[]) => boolean>;
    console: Record<"log" | "warn" | "error", (...args: unknown[]) => void>;
  };
} {
  const state = {
    streams: {
      stdout: (() => true) as (...args: unknown[]) => boolean,
      stderr: (() => true) as (...args: unknown[]) => boolean,
    },
    console: {
      log: (() => {}) as (...args: unknown[]) => void,
      warn: (() => {}) as (...args: unknown[]) => void,
      error: (() => {}) as (...args: unknown[]) => void,
    },
  };

  return {
    state,
    getStreamWrite: (stream) => state.streams[stream],
    setStreamWrite: (stream, fn) => {
      state.streams[stream] = fn;
    },
    getConsoleMethod: (method) => state.console[method],
    setConsoleMethod: (method, fn) => {
      state.console[method] = fn;
    },
  };
}

describe("installLogFileTee", () => {
  // logFileTeeInstalled is module-scoped, so only the *first* call to
  // installLogFileTee() across this whole test file actually installs
  // anything — every call after that (real or fake target) is a documented
  // no-op per the double-invocation guard. That guard behavior itself is
  // exercised end-to-end via the real target in
  // hitl.integration.test.ts's subprocess fixture (which calls
  // installLogFileTee() twice in a fresh process and asserts no double-wrap).
  // This single test is this module's one opportunity to exercise the
  // wrapping/assignment sequencing against a fake target in-process.
  test("wraps the target's stdout/stderr write and console.log/warn/error, and the wrapped stdout write still calls through and tees to the log file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hitl-install-tee-"));
    const logPath = join(dir, "hitl.log");
    const target = makeFakeLogFileTeeTarget();
    const originalStdoutWrite = target.state.streams.stdout;
    const originalStderrWrite = target.state.streams.stderr;
    const originalConsoleLog = target.state.console.log;
    const originalConsoleWarn = target.state.console.warn;
    const originalConsoleError = target.state.console.error;

    try {
      installLogFileTee(logPath, target);

      // Every one of the five targets was reassigned to a wrapper.
      expect(target.state.streams.stdout).not.toBe(originalStdoutWrite);
      expect(target.state.streams.stderr).not.toBe(originalStderrWrite);
      expect(target.state.console.log).not.toBe(originalConsoleLog);
      expect(target.state.console.warn).not.toBe(originalConsoleWarn);
      expect(target.state.console.error).not.toBe(originalConsoleError);

      // The wrapped stdout write still calls through to the fake original
      // (terminal output preserved) and returns its result — proving the
      // wrapper is a real tee, not a replacement.
      const result = target.state.streams.stdout("hello from wrapped write\n");
      expect(result).toBe(true);

      const deadline = Date.now() + 2000;
      let content = "";
      while (Date.now() < deadline) {
        if (existsSync(logPath)) {
          content = readFileSync(logPath, "utf8");
          if (content.includes("hello from wrapped write")) break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(content).toContain("hello from wrapped write");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createAppendLineSink — error handling", () => {
  test("an 'error' event on the underlying write stream is reported via onSinkError, not thrown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hitl-append-sink-err-"));

    try {
      // Pointing the sink at the directory itself (not a file inside it)
      // reliably fails the underlying fs open with EISDIR, asynchronously —
      // createWriteStream() never throws synchronously for this case, so
      // this deterministically exercises the sink.on('error', ...) handler
      // this test is asserting on, unlike a synchronous mkdirSync failure
      // which would never reach it.
      const sinkErrors: Error[] = [];
      const appendLine = createAppendLineSink(dir, (err) => {
        sinkErrors.push(err);
      });

      // Must not throw synchronously — the whole point of the finding this
      // test guards against (an unhandled 'error' event crashing the
      // process) is an *asynchronous* failure mode.
      expect(() =>
        appendLine("a line that should not crash the process\n"),
      ).not.toThrow();

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && sinkErrors.length === 0) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(sinkErrors.length).toBeGreaterThan(0);
      expect(sinkErrors[0]?.message).toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("defaults onSinkError to console.error when not provided — does not throw synchronously", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hitl-append-sink-default-"));
    const logPath = join(dir, "hitl.log");

    try {
      let appendLine: (line: string) => void = () => {};
      expect(() => {
        appendLine = createAppendLineSink(logPath);
      }).not.toThrow();
      appendLine("a line\n");

      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !existsSync(logPath)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(logPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("parseHitlAuthors", () => {
  test("returns [] for undefined", () => {
    expect(parseHitlAuthors(undefined)).toEqual([]);
  });

  test("returns [] for an empty string", () => {
    expect(parseHitlAuthors("")).toEqual([]);
  });

  test("splits a comma-separated list, trims whitespace, and drops empty entries", () => {
    expect(parseHitlAuthors("danmcaulay, dave ,,other-user,")).toEqual([
      "danmcaulay",
      "dave",
      "other-user",
    ]);
  });

  test("returns a single-entry list for a value with no commas", () => {
    expect(parseHitlAuthors("danmcaulay")).toEqual(["danmcaulay"]);
  });
});

describe("parseAdminSessionCookie", () => {
  test("extracts the admin_session cookie as a ready-to-send Cookie value", () => {
    expect(
      parseAdminSessionCookie(
        "admin_session=abc.def; Path=/; HttpOnly; SameSite=Lax",
      ),
    ).toBe("admin_session=abc.def");
  });

  test("finds admin_session when it is not the first cookie in the header", () => {
    expect(
      parseAdminSessionCookie("other=1; Path=/, admin_session=xyz; Path=/"),
    ).toBe("admin_session=xyz");
  });

  test("returns null for a missing or unrelated Set-Cookie header", () => {
    expect(parseAdminSessionCookie(null)).toBeNull();
    expect(parseAdminSessionCookie(undefined)).toBeNull();
    expect(parseAdminSessionCookie("other=1; Path=/")).toBeNull();
  });
});

describe("parseCreatedAgentId", () => {
  test("extracts the id from the success redirect", () => {
    expect(parseCreatedAgentId("/admin/agents/agent-1")).toBe("agent-1");
  });

  test("ignores a trailing query string", () => {
    expect(
      parseCreatedAgentId("/admin/agents/agent-1?warning=restrict_slack"),
    ).toBe("agent-1");
  });

  test("returns null for the /admin/agents/new error redirect", () => {
    expect(
      parseCreatedAgentId("/admin/agents/new?error=invalid_type"),
    ).toBeNull();
    expect(parseCreatedAgentId("/admin/agents/new")).toBeNull();
  });

  test("returns null when there is no Location header", () => {
    expect(parseCreatedAgentId(null)).toBeNull();
    expect(parseCreatedAgentId(undefined)).toBeNull();
    expect(parseCreatedAgentId("")).toBeNull();
  });
});

describe("ensureHitlAgent", () => {
  test("create path: no existing agent — dev-logs in, POSTs the create form, then PATCHes repos when non-empty", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      createFormRoute("/admin/agents/agent-1"),
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({ id: "agent-1", name: "hitl", repos: ["org/repo"] }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as {
        calls: Array<{ method: string; url: string; body?: string }>;
      }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "POST", "PATCH"]);
    // The retired POST /agents JSON route must not be called — creation goes
    // through the admin UI's form endpoint instead.
    expect(calls[2].url).toEndWith("/admin/agents");
    expect(calls[1].url).toEndWith("/admin/dev-login");
    const form = new URLSearchParams(calls[2].body ?? "");
    expect(form.get("name")).toBe("hitl");
    expect(form.get("type")).toBe("coding");
    // The task store gives an agent with no account no access.
    expect(form.get("accountId")).toBe("default");
    // No `runtime` field → self-hosted, matching the retired JSON body.
    expect(form.get("runtime")).toBeNull();
    expect(JSON.parse(calls[3].body ?? "{}")).toEqual({ repos: ["org/repo"] });
  });

  test("create path: no existing agent, HITL_REPOS empty — creates, skips PATCH", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      createFormRoute("/admin/agents/agent-1"),
    ]);

    const id = await ensureHitlAgent(fetchDouble, []);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "POST"]);
  });

  test("create path: success redirect carrying a ?warning= query still yields the agent id", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      createFormRoute(
        "/admin/agents/agent-9?warning=restrict_slack_no_members",
      ),
    ]);

    expect(await ensureHitlAgent(fetchDouble, [])).toBe("agent-9");
  });

  test("failure path: dev-login returns no session cookie — returns null, never POSTs", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/admin/dev-login"),
        respond: () => new Response("Not Found", { status: 404 }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBeNull();
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("failure path: create form redirects back to /admin/agents/new with an error — returns null", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      createFormRoute("/admin/agents/new?error=invalid_type"),
    ]);

    expect(await ensureHitlAgent(fetchDouble, ["org/repo"])).toBeNull();
  });

  test("existing-agent-match path: repos already match — no PATCH issued", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({ id: "agent-1", name: "hitl", repos: ["org/repo"] }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("existing unassigned agent (accountId null) — PATCHes it onto the default account", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: [],
            accountId: null,
          }),
      },
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () => json({ id: "agent-1", accountId: "default" }),
      },
    ]);

    expect(await ensureHitlAgent(fetchDouble, ["org/repo"], [])).toBe(
      "agent-1",
    );
    const calls = (
      fetchDouble as unknown as {
        calls: Array<{ method: string; body?: string }>;
      }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "PATCH"]);
    expect(JSON.parse(calls[2].body ?? "{}")).toEqual({
      accountId: "default",
    });
  });

  test("existing agent already in an account — leaves the account alone", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: [],
            accountId: "acct-other",
          }),
      },
    ]);

    expect(await ensureHitlAgent(fetchDouble, ["org/repo"], [])).toBe(
      "agent-1",
    );
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("existing-agent-mismatch path: repos differ — fetches detail then PATCHes", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({ id: "agent-1", name: "hitl", repos: ["org/old"] }),
      },
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({ id: "agent-1", name: "hitl", repos: ["org/new"] }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/new"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as {
        calls: Array<{ method: string; url: string; body?: string }>;
      }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "PATCH"]);
    expect(JSON.parse(calls[2].body ?? "{}")).toEqual({ repos: ["org/new"] });
  });

  test("failure path: GET /agents non-ok — returns null, no further calls", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json({ error: "forbidden" }, 403),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBeNull();
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls).toHaveLength(1);
  });

  test("failure path: POST /admin/agents non-ok with no redirect — returns null", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      {
        method: "POST",
        match: (url) => url.endsWith("/admin/agents"),
        respond: () => new Response("Forbidden", { status: 403 }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBeNull();
  });

  test("failure path: PATCH non-ok on mismatch — still returns the existing agent id", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({ id: "agent-1", name: "hitl", repos: ["org/old"] }),
      },
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () => json({ error: "boom" }, 500),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/new"]);

    expect(id).toBe("agent-1");
  });

  test("failure path: GET /agents/:id detail fetch non-ok on existing agent — returns summary id", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () => json({ error: "boom" }, 500),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"]);

    expect(id).toBe("agent-1");
  });

  test("create path: no existing agent — creates, then PATCHes reviewAuthorAllowlist when non-empty", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () => json([]),
      },
      devLoginRoute(),
      createFormRoute("/admin/agents/agent-1"),
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: [],
            reviewAuthorAllowlist: ["danmcaulay"],
          }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, [], ["danmcaulay"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as {
        calls: Array<{ method: string; url: string; body?: string }>;
      }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "POST", "PATCH"]);
    expect(JSON.parse(calls[3].body ?? "{}")).toEqual({
      reviewAuthorAllowlist: ["danmcaulay"],
    });
  });

  test("existing-agent-match path: reviewAuthorAllowlist already matches — no PATCH issued", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: ["danmcaulay"],
          }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"], ["danmcaulay"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as { calls: Array<{ method: string }> }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET"]);
  });

  test("existing-agent-mismatch path: reviewAuthorAllowlist differs (repos match) — fetches detail then PATCHes reviewAuthorAllowlist", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: ["old-user"],
          }),
      },
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: ["new-user"],
          }),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"], ["new-user"]);

    expect(id).toBe("agent-1");
    const calls = (
      fetchDouble as unknown as {
        calls: Array<{ method: string; url: string; body?: string }>;
      }
    ).calls;
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "PATCH"]);
    expect(JSON.parse(calls[2].body ?? "{}")).toEqual({
      reviewAuthorAllowlist: ["new-user"],
    });
  });

  test("failure path: PATCH non-ok on reviewAuthorAllowlist mismatch — still returns the existing agent id", async () => {
    const fetchDouble = makeFetchDouble([
      {
        method: "GET",
        match: (url) => url.endsWith("/agents"),
        respond: () =>
          json([{ id: "agent-1", name: "hitl", selfHosted: true }]),
      },
      {
        method: "GET",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () =>
          json({
            id: "agent-1",
            name: "hitl",
            repos: ["org/repo"],
            reviewAuthorAllowlist: ["old-user"],
          }),
      },
      {
        method: "PATCH",
        match: (url) => url.endsWith("/agents/agent-1"),
        respond: () => json({ error: "boom" }, 500),
      },
    ]);

    const id = await ensureHitlAgent(fetchDouble, ["org/repo"], ["new-user"]);

    expect(id).toBe("agent-1");
  });
});

describe("runWithPatchOutcomeCheck", () => {
  const PR = "org/repo#7";
  const unsettled: PatchStateSnapshot = {
    headSha: "aaaaaaa1111",
    findingRefs: ["f1"],
    mergeDirty: false,
    ciFailing: false,
  };

  function harness(snaps: Array<PatchStateSnapshot | null>) {
    const escalations: Array<{
      recordId: string;
      reason: string;
      headSha: string;
    }> = [];
    let i = 0;
    return {
      escalations,
      snapshot: async () => snaps[Math.min(i++, snaps.length - 1)] ?? null,
      escalate: async (
        recordId: string,
        _id: string,
        reason: string,
        headSha: string,
      ) => {
        escalations.push({ recordId, reason, headSha });
      },
    };
  }

  test("escalates an unchanged, unsettled run", async () => {
    const h = harness([unsettled, { ...unsettled }]);
    const code = await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h.snapshot,
      escalate: h.escalate,
    });
    expect(code).toBe(0);
    expect(h.escalations).toHaveLength(1);
    expect(h.escalations[0]?.recordId).toBe("rec1");
    expect(h.escalations[0]?.headSha).toBe(unsettled.headSha);
  });

  test("does not escalate a settled run", async () => {
    const h = harness([
      unsettled,
      { ...unsettled, headSha: "bbbbbbb2222", findingRefs: [] },
    ]);
    await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h.snapshot,
      escalate: h.escalate,
    });
    expect(h.escalations).toHaveLength(0);
  });

  test("does not escalate a changed run", async () => {
    const h = harness([unsettled, { ...unsettled, headSha: "ccccccc3333" }]);
    await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h.snapshot,
      escalate: h.escalate,
    });
    expect(h.escalations).toHaveLength(0);
  });

  test("nonzero exit code goes through the same check", async () => {
    const h = harness([unsettled, { ...unsettled }]);
    const code = await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 137,
      snapshot: h.snapshot,
      escalate: h.escalate,
    });
    expect(code).toBe(137);
    expect(h.escalations).toHaveLength(1);
  });

  test("a throwing spawn still runs the check and rethrows", async () => {
    const h = harness([unsettled, { ...unsettled }]);
    await expect(
      runWithPatchOutcomeCheck({
        phase: "patch",
        prId: PR,
        recordId: "rec1",
        spawn: async () => {
          throw new Error("boom");
        },
        snapshot: h.snapshot,
        escalate: h.escalate,
      }),
    ).rejects.toThrow("boom");
    expect(h.escalations).toHaveLength(1);
  });

  test("review dispatches and failed snapshots skip the check", async () => {
    const h = harness([unsettled, { ...unsettled }]);
    await runWithPatchOutcomeCheck({
      phase: "review",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h.snapshot,
      escalate: h.escalate,
    });
    const h2 = harness([null, { ...unsettled }]);
    await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h2.snapshot,
      escalate: h2.escalate,
    });
    expect(h.escalations).toHaveLength(0);
    expect(h2.escalations).toHaveLength(0);
  });

  test("escalation failure is swallowed", async () => {
    const h = harness([unsettled, { ...unsettled }]);
    const code = await runWithPatchOutcomeCheck({
      phase: "patch",
      prId: PR,
      recordId: "rec1",
      spawn: async () => 0,
      snapshot: h.snapshot,
      escalate: async () => {
        throw new Error("store down");
      },
    });
    expect(code).toBe(0);
  });
});
