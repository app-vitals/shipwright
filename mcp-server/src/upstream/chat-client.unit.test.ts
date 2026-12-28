import { afterEach, describe, expect, test } from "bun:test";
import {
  CHAT_API_ROUTES,
  ChatClient,
  type ChatPerson,
  isAllowedChatRequest,
} from "./chat-client.ts";
import { UpstreamError } from "./upstream-reader.ts";

const KEY = "chat-secret-key-xyz";
const BASE = "http://admin.internal:3000/";
const PERSON: ChatPerson = { email: "dana@example.com" };

interface Call {
  url: string;
  init: RequestInit;
}

function recorder(res: () => Response = () => Response.json({ ok: true })) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return res();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function client(fetchImpl: typeof fetch, baseUrl = BASE): ChatClient {
  return new ChatClient({ baseUrl, key: KEY, fetchImpl });
}

/** Every named method, called with ordinary ids. */
const CALLS: Record<
  string,
  (c: ChatClient, ids?: string[]) => Promise<unknown>
> = {
  listAgents: (c) => c.listAgents(PERSON),
  listThreads: (c, [a = "a1"] = []) =>
    c.listThreads(PERSON, a, { q: "release", limit: 5 }),
  startThread: (c, [a = "a1"] = []) =>
    c.startThread(PERSON, a, {
      title: "Release",
      text: "Is it blocked?",
      clientRequestId: "r1",
    }),
  getThread: (c, [a = "a1", t = "t1"] = []) =>
    c.getThread(PERSON, a, t, { limit: 10 }),
  renameThread: (c, [a = "a1", t = "t1"] = []) =>
    c.renameThread(PERSON, a, t, "New title"),
  send: (c, [a = "a1", t = "t1"] = []) =>
    c.send(PERSON, a, t, { text: "hi", clientRequestId: "r2" }),
  getMessage: (c, [a = "a1", t = "t1", m = "m1"] = []) =>
    c.getMessage(PERSON, a, t, m),
  cancel: (c, [a = "a1", t = "t1", m = "m1"] = []) => c.cancel(PERSON, a, t, m),
  getAttachment: (c, [a = "a1", t = "t1", m = "m1"] = []) =>
    c.getAttachment(PERSON, a, t, m),
  waitForReply: (c, [a = "a1", t = "t1", m = "m1"] = []) =>
    c.waitForReply(PERSON, { agentId: a, threadId: t, messageId: m }, 0),
};

/** How many path ids (agent, thread, message) each method takes. */
const ID_COUNT: Record<string, number> = {
  listAgents: 0,
  listThreads: 1,
  startThread: 1,
  getThread: 2,
  renameThread: 2,
  send: 2,
  getMessage: 3,
  cancel: 3,
  getAttachment: 3,
  waitForReply: 3,
};

describe("ChatClient surface", () => {
  test("exposes named methods only, no generic request/get/post", () => {
    const methods = Object.getOwnPropertyNames(ChatClient.prototype).filter(
      (m) => m !== "constructor",
    );
    expect(methods.sort()).toEqual(Object.keys(CALLS).sort());
  });

  test("each named method sends exactly its allow-listed method and path", async () => {
    const expected: Record<string, string> = {
      listAgents: "GET /chat-api/agents",
      listThreads: "GET /chat-api/agents/a1/threads",
      startThread: "POST /chat-api/agents/a1/threads",
      getThread: "GET /chat-api/agents/a1/threads/t1",
      renameThread: "PATCH /chat-api/agents/a1/threads/t1",
      send: "POST /chat-api/agents/a1/threads/t1/messages",
      getMessage: "GET /chat-api/agents/a1/threads/t1/messages/m1",
      cancel: "POST /chat-api/agents/a1/threads/t1/messages/m1/cancel",
      getAttachment:
        "GET /chat-api/agents/a1/threads/t1/messages/m1/attachment",
      waitForReply: "GET /chat-api/agents/a1/threads/t1/messages/m1",
    };
    for (const [name, call] of Object.entries(CALLS)) {
      const r = recorder(() =>
        name === "getAttachment"
          ? new Response(new Uint8Array([1, 2]), {
              headers: {
                "content-disposition": 'attachment; filename="notes.txt"',
              },
            })
          : Response.json({ ok: true }),
      );
      await call(client(r.fetchImpl));
      expect(r.calls).toHaveLength(1);
      const url = new URL(r.calls[0]?.url);
      expect(url.origin).toBe("http://admin.internal:3000");
      expect(`${r.calls[0]?.init.method} ${url.pathname}`).toBe(
        expected[name] as string,
      );
    }
  });

  test("sends the chat key, the acting person and a JSON body; never follows redirects", async () => {
    const r = recorder();
    await new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: r.fetchImpl,
    }).send({ email: "dana@example.com", name: "Dana" }, "a1", "t1", {
      text: "hi",
      clientRequestId: "r2",
    });
    const init = r.calls[0]?.init ?? {};
    const headers = init.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers["x-chat-person-email"]).toBe("dana@example.com");
    expect(headers["x-chat-person-name"]).toBe("Dana");
    expect(headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      text: "hi",
      clientRequestId: "r2",
    });
    expect(init.redirect).toBe("error");
  });

  test("reads send no body; rename sends only the title", async () => {
    const r = recorder();
    await CALLS.getThread?.(client(r.fetchImpl));
    await CALLS.renameThread?.(client(r.fetchImpl));
    expect(r.calls[0]?.init.body).toBeUndefined();
    expect(r.calls[0]?.url).toBe(
      "http://admin.internal:3000/chat-api/agents/a1/threads/t1?limit=10",
    );
    expect(JSON.parse(String(r.calls[1]?.init.body))).toEqual({
      title: "New title",
    });
    await CALLS.cancel?.(client(r.fetchImpl));
    expect(r.calls[2]?.init.body).toBeUndefined();
  });

  test("keeps a base path prefix", async () => {
    const r = recorder();
    await client(
      r.fetchImpl,
      "http://admin.internal:3000/platform/",
    ).listAgents(PERSON);
    expect(r.calls[0]?.url).toBe(
      "http://admin.internal:3000/platform/chat-api/agents",
    );
  });

  test("returns attachment bytes and the file name", async () => {
    const r = recorder(
      () =>
        new Response(new Uint8Array([104, 105]), {
          headers: { "content-disposition": 'attachment; filename="a.txt"' },
        }),
    );
    expect(await CALLS.getAttachment?.(client(r.fetchImpl))).toEqual({
      filename: "a.txt",
      bytes: new Uint8Array([104, 105]),
    });
  });

  test("refuses a person without an email before any request", async () => {
    const r = recorder();
    const e = await client(r.fetchImpl)
      .listAgents({ email: "  " })
      .catch((x) => x);
    expect(e).toBeInstanceOf(UpstreamError);
    expect(r.calls).toHaveLength(0);
  });
});

describe("allow-list", () => {
  test("lists exactly the admin chat API routes, with no delete", () => {
    expect(CHAT_API_ROUTES.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /chat-api/agents",
      "GET /chat-api/agents/{agentId}/threads",
      "POST /chat-api/agents/{agentId}/threads",
      "GET /chat-api/agents/{agentId}/threads/{threadId}",
      "PATCH /chat-api/agents/{agentId}/threads/{threadId}",
      "POST /chat-api/agents/{agentId}/threads/{threadId}/messages",
      "GET /chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}",
      "POST /chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}/cancel",
      "GET /chat-api/agents/{agentId}/threads/{threadId}/messages/{messageId}/attachment",
    ]);
  });

  test("accepts allow-listed pairs", () => {
    expect(isAllowedChatRequest("GET", "/chat-api/agents")).toBe(true);
    expect(
      isAllowedChatRequest("POST", "/chat-api/agents/a1/threads/t1/messages"),
    ).toBe(true);
    expect(
      isAllowedChatRequest(
        "POST",
        "/chat-api/agents/a%2F1/threads/t1/messages/m1/cancel",
      ),
    ).toBe(true);
  });

  test("refuses off-list methods, paths and dot segments", () => {
    for (const [method, path] of [
      ["DELETE", "/chat-api/agents/a1/threads/t1"],
      ["POST", "/chat-api/agents"],
      ["PUT", "/chat-api/agents/a1/threads/t1"],
      ["GET", "/agents/a1"],
      ["GET", "/chat-api/agents/a1"],
      ["GET", "/chat-api/agents//threads"],
      ["GET", "/chat-api/agents/../threads"],
      ["GET", "/chat-api/agents/./threads"],
      ["GET", "/chat-api/agents/a1/threads/t1/messages/m1/attachment/x"],
      ["POST", "/chat-api/agents/a1/threads/t1/messages/m1"],
      ["get", "/chat-api/agents"],
    ] as const) {
      expect(isAllowedChatRequest(method, path)).toBe(false);
    }
  });
});

describe("hostile ids never leave the allow-list or the admin host", () => {
  const HOSTILE = [
    "..",
    ".",
    "",
    "../../agents/a1/envs",
    "http://evil.example/x",
    "//evil.example",
    "a1?x=1",
    "a1#frag",
    "%2e%2e",
    "a1/threads",
    "evil.example@admin",
  ];

  test("every method either refuses before fetch or stays on an allowed route", async () => {
    for (const [name, call] of Object.entries(CALLS)) {
      for (const bad of HOSTILE) {
        for (let pos = 0; pos < (ID_COUNT[name] as number); pos++) {
          const ids = ["a1", "t1", "m1"];
          ids[pos] = bad;
          const r = recorder();
          const result = await call(client(r.fetchImpl), ids).catch((x) => x);
          for (const c of r.calls) {
            const url = new URL(c.url);
            expect(url.origin).toBe("http://admin.internal:3000");
            expect(url.username).toBe("");
            expect(
              isAllowedChatRequest(String(c.init.method), url.pathname),
            ).toBe(true);
          }
          if (r.calls.length === 0)
            expect(result).toBeInstanceOf(UpstreamError);
        }
      }
    }
  });

  test("dot and empty ids are refused without a request", async () => {
    for (const bad of ["", ".", ".."]) {
      const r = recorder();
      const e = await client(r.fetchImpl)
        .getThread(PERSON, bad, "t1")
        .catch((x) => x);
      expect(e).toBeInstanceOf(UpstreamError);
      expect((e as Error).message).toBe(
        "admin-chat request refused: not an allowed chat API call",
      );
      expect(r.calls).toHaveLength(0);
    }
  });
});

describe("redirects to another host are not followed (real sockets)", () => {
  const servers: ReturnType<typeof Bun.serve>[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  test("a 302 to another host fails and the other host gets nothing", async () => {
    const elsewhere: string[] = [];
    const other = Bun.serve({
      port: 0,
      fetch(req) {
        elsewhere.push(req.url);
        return Response.json({ stolen: true });
      },
    });
    servers.push(other);
    const admin = Bun.serve({
      port: 0,
      fetch: () =>
        new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${other.port}/steal` },
        }),
    });
    servers.push(admin);
    const c = new ChatClient({
      baseUrl: `http://localhost:${admin.port}`,
      key: KEY,
      logFailure: () => {},
    });
    const e = await c.listAgents(PERSON).catch((x) => x);
    expect(e).toBeInstanceOf(UpstreamError);
    expect((e as Error).message).not.toContain(KEY);
    expect(elsewhere).toEqual([]);
  });
});

describe("errors", () => {
  test("non-2xx names admin-chat and status, never the key, host or body", async () => {
    const r = recorder(
      () => new Response(`boom ${KEY} admin.internal`, { status: 403 }),
    );
    const e = (await CALLS.send?.(client(r.fetchImpl)).catch(
      (x) => x,
    )) as UpstreamError;
    expect(e).toBeInstanceOf(UpstreamError);
    expect(e.upstream).toBe("admin-chat");
    expect(e.status).toBe(403);
    expect(e.message).toBe(
      "admin-chat upstream returned status 403: not allowed",
    );
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain("admin.internal");
    expect(e.message).not.toContain("boom");
  });

  const refusal = (status: number, body: unknown, headers = {}) =>
    recorder(() => Response.json(body, { status, headers }));

  test("admin refusals reach the caller as readable, safe messages", async () => {
    const cases: [number, unknown, string][] = [
      [
        404,
        { error: "Agent not found" },
        "admin-chat upstream returned status 404: not found, or you do not have access to it: Agent not found",
      ],
      [
        403,
        { error: "Sending is blocked: the agent's account is suspended" },
        "admin-chat upstream returned status 403: not allowed: Sending is blocked: the agent's account is suspended",
      ],
      [
        429,
        {
          error: "Too many messages: at most 30 per minute",
          retryAfterSeconds: 12,
          retryAt: "2026-01-01T00:01:00.000Z",
        },
        "admin-chat upstream returned status 429: rate limited: Too many messages: at most 30 per minute: retry after 12 seconds",
      ],
      [
        413,
        { error: "Message is too long" },
        "admin-chat upstream returned status 413: too large: Message is too long",
      ],
      [
        503,
        { error: `internal ${KEY}` },
        "admin-chat upstream returned status 503: the admin chat API is unavailable; try again later",
      ],
    ];
    for (const [status, body, message] of cases) {
      const r = refusal(status, body);
      const e = (await CALLS.send?.(client(r.fetchImpl)).catch(
        (x) => x,
      )) as UpstreamError;
      expect(e).toBeInstanceOf(UpstreamError);
      expect(e.status).toBe(status);
      expect(e.message).toBe(message);
    }
  });

  test("the admin's error text is cut, flattened and masks the key and host", async () => {
    const r = refusal(400, {
      error: `bad\n\u0007input ${KEY} at admin.internal:3000 ${"x".repeat(500)}`,
    });
    const e = (await CALLS.send?.(client(r.fetchImpl)).catch(
      (x) => x,
    )) as UpstreamError;
    expect(e.message).not.toContain(KEY);
    expect(e.message).not.toContain("admin.internal");
    expect(e.message).not.toContain("\n");
    expect(e.message).not.toContain(String.fromCharCode(7));
    expect(e.message).toContain("bad input [redacted]");
    expect(e.message.length).toBeLessThan(450);
  });
});

/** A fake admin whose message GET answers `working` until `replyAfter` polls. */
function waitingAdmin(replyAfter: number) {
  let polls = 0;
  const fetchImpl = (async () => {
    polls++;
    return Response.json(
      polls > replyAfter
        ? {
            message: { id: "m1", state: { state: "replied", replyId: "m2" } },
            reply: { id: "m2", role: "assistant", text: "Not blocked." },
          }
        : { message: { id: "m1", state: { state: "working" } }, reply: null },
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, polls: () => polls };
}

/** Injected clock and sleep: sleeping advances the clock, no real time passes. */
function fakeTime() {
  let t = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
  };
}

const REF = { agentId: "a1", threadId: "t1", messageId: "m1" };

describe("waitForReply", () => {
  test("polls until the admin reports a reply, sleeping between polls", async () => {
    const admin = waitingAdmin(3);
    const time = fakeTime();
    const c = new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
      now: time.now,
      sleep: time.sleep,
    });
    const r = (await c.waitForReply(PERSON, REF, 20)) as {
      reply: { text: string };
    };
    expect(r.reply.text).toBe("Not blocked.");
    expect(admin.polls()).toBe(4);
    expect(time.sleeps).toEqual([1000, 1000, 1000]);
  });

  test("stops at the wait and returns the last (still working) state", async () => {
    const admin = waitingAdmin(1_000);
    const time = fakeTime();
    const c = new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
      now: time.now,
      sleep: time.sleep,
      pollIntervalMs: 2000,
    });
    const r = (await c.waitForReply(PERSON, REF, 5)) as {
      message: { state: { state: string } };
    };
    expect(r.message.state.state).toBe("working");
    expect(time.sleeps).toEqual([2000, 2000, 1000]);
  });

  test("never waits longer than the configured maximum (default 45 s)", async () => {
    for (const [max, expected] of [
      [undefined, 45_000],
      [10, 10_000],
    ] as const) {
      const time = fakeTime();
      const c = new ChatClient({
        baseUrl: BASE,
        key: KEY,
        fetchImpl: waitingAdmin(1_000_000).fetchImpl,
        now: time.now,
        sleep: time.sleep,
        ...(max !== undefined ? { maxWaitSeconds: max } : {}),
      });
      await c.waitForReply(PERSON, REF, 600);
      expect(time.sleeps.reduce((a, b) => a + b, 0)).toBe(expected);
    }
  });

  test("a result already in hand that is not waiting costs no request", async () => {
    const r = recorder();
    const done = {
      message: { state: { state: "replied" } },
      reply: { id: "m2", text: "Done." },
    };
    expect(await client(r.fetchImpl).waitForReply(PERSON, REF, 20, done)).toBe(
      done,
    );
    expect(r.calls).toHaveLength(0);
  });

  test("an answered send response without its reply is read once", async () => {
    const admin = waitingAdmin(0);
    const sent = { message: { id: "m1", state: { state: "replied" } } };
    const r = (await new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
    }).waitForReply(PERSON, REF, 20, sent)) as { reply: { text: string } };
    expect(r.reply.text).toBe("Not blocked.");
    expect(admin.polls()).toBe(1);
  });

  test("a waiting send response stands in for the first poll", async () => {
    const admin = waitingAdmin(0);
    const time = fakeTime();
    const sent = { message: { id: "m1", state: { state: "queued" } } };
    await new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
      now: time.now,
      sleep: time.sleep,
    }).waitForReply(PERSON, REF, 20, sent);
    expect(admin.polls()).toBe(1);
    expect(time.sleeps).toEqual([1000]);
  });

  test("wait 0 makes one read and no sleep", async () => {
    const admin = waitingAdmin(1_000);
    const time = fakeTime();
    await new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
      now: time.now,
      sleep: time.sleep,
    }).waitForReply(PERSON, REF, 0);
    expect(admin.polls()).toBe(1);
    expect(time.sleeps).toEqual([]);
  });
});

describe("concurrency while waiting", () => {
  test("while one call waits, three other calls complete (one slot)", async () => {
    let releaseSleep: () => void = () => {};
    const sleeping = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });
    let sleepStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    let t = 0;
    const admin = waitingAdmin(1);
    const c = new ChatClient({
      baseUrl: BASE,
      key: KEY,
      fetchImpl: admin.fetchImpl,
      // A single slot: if the sleep held it, nothing else could run.
      maxInFlight: 1,
      now: () => t,
      sleep: async (ms) => {
        sleepStarted();
        await sleeping;
        t += ms;
      },
    });
    const waiting = c.waitForReply(PERSON, REF, 20);
    await started;
    const others = await Promise.all([
      c.listAgents(PERSON),
      c.listThreads(PERSON, "a1"),
      c.getThread(PERSON, "a1", "t1"),
    ]);
    expect(others).toHaveLength(3);
    releaseSleep();
    const r = (await waiting) as { reply: { text: string } };
    expect(r.reply.text).toBe("Not blocked.");
  });
});
