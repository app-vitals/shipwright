/**
 * Tool-to-upstream contract: every route and query parameter a registry tool
 * sends upstream must be described by the task-store OpenAPI document or the
 * metrics app's OpenAPI document, and every row field a tool lists must exist
 * in the response schema of a route it calls. A failure names the tool.
 *
 * Each tool is walked with its `exampleInput` against a recording fetch, so the
 * routes and parameters checked are the ones the handler really sends. The
 * metrics app is loaded by computed path (test-only), as in the catalog's
 * route-coverage test, so mcp-server's typecheck never pulls its sources in.
 *
 * The chat client is held to the admin chat API the same way: the method, path,
 * query, headers and request body of every client method and chat tool must be
 * described by the OpenAPI document shipped in the pinned
 * @app-vitals/agent-admin package.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "./testing.ts";
import { chatRegistry } from "./tools/chat/chat-registry.ts";
import { ToolInputError } from "./tools/errors.ts";
import { registry, type ToolModule } from "./tools/registry.ts";
import {
  CHAT_API_ROUTES,
  ChatClient,
  type ChatInlineFile,
  type ChatPerson,
  type ChatSendBody,
  type ChatStartBody,
  type ChatThreadListQuery,
  type ChatThreadPageQuery,
} from "./upstream/chat-client.ts";

// biome-ignore lint/suspicious/noExplicitAny: OpenAPI documents are walked untyped
type Json = Record<string, any>;

interface Spec {
  /** Path template -> GET operation. */
  paths: Record<string, Json>;
  schemas: Record<string, Json>;
}

interface Call {
  upstream: "task-store" | "metrics";
  path: string;
  params: string[];
}

const ROOT = join(import.meta.dir, "../..");

function taskStoreSpec(): Spec {
  const doc = JSON.parse(
    readFileSync(join(ROOT, "task-store/openapi.json"), "utf8"),
  ) as Json;
  return toSpec(doc);
}

async function metricsSpec(): Promise<Spec> {
  const src = join(ROOT, "metrics/src");
  const load = async (f: string) => (await import(join(src, f))) as Json;
  const { createMetricsApp } = await load("api.ts");
  const { parseApiKeys } = await load("lib/api-auth.ts");
  const { makeAccountsClientMock } = await load("lib/test-helpers.ts");
  const app = createMetricsApp(
    parseApiKeys("admin:sk_contract_key:*"),
    makeAccountsClientMock(async () => []),
    {
      provider: {
        query: async () => {
          throw new Error("provider must not be reached");
        },
      },
      sessionSecret: "contract-session-secret-32-bytes!",
      qualityTabEnabled: true,
    },
  );
  return toSpec(
    app.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "metrics", version: "0" },
    }),
  );
}

function toSpec(doc: Json): Spec {
  const paths: Record<string, Json> = {};
  for (const [path, item] of Object.entries<Json>(doc.paths ?? {})) {
    if (item.get) paths[path] = item.get;
  }
  return { paths, schemas: doc.components?.schemas ?? {} };
}

/** Walk every tool with its example input and record each upstream GET. */
async function recordCalls(tool: ToolModule): Promise<Call[]> {
  const inputs = [tool.exampleInput ?? {}, ...(EXTRA_INPUTS[tool.name] ?? [])];
  return (await Promise.all(inputs.map((i) => recordOne(tool, i)))).flat();
}

/**
 * Canned task-store bodies, keyed by exact path, so tools that read a row and
 * then follow it (pr_get, task_get, session_get, blocked_overview) reach their
 * follow-up routes. A number is answered as that HTTP status with an empty body.
 * No body carries `nextCursor`, so every paged read stops after one page.
 */
const CANNED: Record<string, unknown> = {
  // pr_get resolves its id here.
  "/prs": {
    prs: [{ id: "p1", repo: "o/r", prNumber: 2, blocked: true }],
  },
  "/prs/p1": {
    id: "p1",
    repo: "o/r",
    prNumber: 1,
    taskId: "t1",
    prCreatedAt: "2026-01-01T00:00:00Z",
  },
  "/tasks": {
    tasks: [{ id: "t1", repo: "o/r", pr: 1, session: "s1", status: "blocked" }],
  },
  "/tasks/t1": {
    id: "t1",
    repo: "o/r",
    pr: 1,
    createdAt: "2026-01-01T00:00:00Z",
  },
  "/sessions/my-session": { slug: "my-session", accountId: "a1" },
  // An ambiguous slug makes session_get list the accounts holding it.
  "/sessions/ambiguous": 422,
};

async function recordOne(tool: ToolModule, input: unknown): Promise<Call[]> {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    const upstream = u.host.startsWith("metrics") ? "metrics" : "task-store";
    calls.push({
      upstream,
      path: u.pathname,
      params: [...new Set(u.searchParams.keys())],
    });
    const canned = upstream === "task-store" ? CANNED[u.pathname] : undefined;
    if (typeof canned === "number")
      return new Response("{}", { status: canned });
    return new Response(JSON.stringify(canned ?? {}), { status: 200 });
  }) as unknown as typeof fetch;
  const args = tool.inputSchema.parse(input);
  try {
    await tool.handler(args, fakeContext(fetchImpl));
  } catch (err) {
    if (!(err instanceof ToolInputError)) throw err;
  }
  return calls;
}

function templateRegex(template: string): RegExp {
  const body = template
    .split(/\{[^}]+\}/)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${body}$`);
}

function findOperation(spec: Spec, path: string) {
  const exact = spec.paths[path];
  if (exact) return { template: path, op: exact };
  for (const [template, op] of Object.entries(spec.paths)) {
    if (template.includes("{") && templateRegex(template).test(path))
      return { template, op };
  }
  return null;
}

function queryNames(op: Json): Set<string> {
  const names = new Set<string>();
  for (const p of op.parameters ?? []) if (p.in === "query") names.add(p.name);
  return names;
}

/** Every property name reachable from a schema, `$ref`s resolved. */
function propertyNames(spec: Spec, schema: Json | undefined): Set<string> {
  const out = new Set<string>();
  const seen = new Set<string>();
  const visit = (s: Json | undefined): void => {
    if (!s || typeof s !== "object") return;
    if (typeof s.$ref === "string") {
      const name = s.$ref.split("/").pop() as string;
      if (seen.has(name)) return;
      seen.add(name);
      visit(spec.schemas[name]);
      return;
    }
    for (const [k, v] of Object.entries<Json>(s.properties ?? {})) {
      out.add(k);
      visit(v);
    }
    visit(s.items);
    if (typeof s.additionalProperties === "object")
      visit(s.additionalProperties);
    for (const key of ["allOf", "anyOf", "oneOf"])
      for (const sub of s[key] ?? []) visit(sub);
  };
  visit(schema);
  return out;
}

function responseSchema(op: Json): Json | undefined {
  return op.responses?.["200"]?.content?.["application/json"]?.schema;
}

/**
 * Row fields a tool computes itself, or that the upstream only returns as a
 * dynamic key, so no response schema can list them. Each needs a reason.
 */
const DERIVED_ROW_FIELDS: Record<string, readonly string[]> = {
  // Built from the caller's identity and the server build, not an upstream row.
  whoami: [
    "email",
    "isAdmin",
    "serverVersion",
    "optionalData.qualityMetrics",
    "optionalData.oneShotEvidence",
  ],
  // `pr` is the finding's `prRecordId`, renamed for the model.
  review_findings: ["findings[].pr"],
  // The account name is looked up from /metrics/accounts and added to each row.
  sessions_list: ["account"],
  // The envelope the tool wraps around the upstream figures it forwards.
  metric_get: ["metric", "figures", "comparison"],
  adherence_explain: ["compare", "comparison"],
  // Joined from the verdict's `verdictMissedParts` array.
  perfect_pr: ["missedParts"],
};

/** Extra inputs that make a tool reach routes its `exampleInput` does not. */
const EXTRA_INPUTS: Record<string, readonly Record<string, unknown>[]> = {
  review_findings: [
    { period: "30d", groupBy: "severity", listGroup: "important" },
  ],
  session_get: [{ slug: "ambiguous" }],
};

/** Tools that answer from in-repo data and never call an upstream. */
const NO_UPSTREAM = new Set(["metrics_catalog"]);

/** Follow-up routes each tool must reach with the canned bodies above. */
const FOLLOW_UPS: Record<string, readonly string[]> = {
  pr_get: ["/prs", "/prs/p1"],
  task_get: ["/tasks/t1", "/tasks/t1/events", "/block-episodes", "/prs"],
  session_get: ["/sessions/my-session", "/tasks", "/prs", "/sessions"],
  blocked_overview: ["/blocked-summary", "/block-episodes/summary"],
};

interface Specs {
  "task-store": Spec;
  metrics: Spec;
}

/** One problem string per mismatch, each starting with the tool's name. */
export function contractProblems(
  specs: Specs,
  calls: Map<string, Call[]>,
  tools: readonly ToolModule[] = registry,
): string[] {
  const problems: string[] = [];
  for (const tool of tools) {
    const toolCalls = calls.get(tool.name) ?? [];
    const fields = new Set<string>();
    for (const call of toolCalls) {
      const spec = specs[call.upstream];
      const found = findOperation(spec, call.path);
      if (!found) {
        problems.push(
          `${tool.name}: route GET ${call.path} is not in the ${call.upstream} API description`,
        );
        continue;
      }
      const known = queryNames(found.op);
      for (const param of call.params) {
        if (!known.has(param))
          problems.push(
            `${tool.name}: query parameter "${param}" is not accepted by ${call.upstream} GET ${found.template}`,
          );
      }
      for (const f of propertyNames(spec, responseSchema(found.op)))
        fields.add(f);
    }
    if (toolCalls.length === 0 || !tool.rowFields) continue;
    const derived = new Set(DERIVED_ROW_FIELDS[tool.name] ?? []);
    for (const field of tool.rowFields) {
      // Nested entries are written `a.b[].c`; the schema lists the leaf name.
      const leaf = field
        .split(/[.[\]]+/)
        .filter(Boolean)
        .pop() as string;
      if (!fields.has(leaf) && !derived.has(field))
        problems.push(
          `${tool.name}: row field "${field}" is not in the response schema of any route the tool calls`,
        );
    }
  }
  return problems;
}

async function setup() {
  const specs: Specs = {
    "task-store": taskStoreSpec(),
    metrics: await metricsSpec(),
  };
  const calls = new Map<string, Call[]>();
  for (const tool of registry) calls.set(tool.name, await recordCalls(tool));
  return { specs, calls };
}

describe("tool-to-upstream contract", () => {
  it("every registry tool sends only routes and parameters its upstream describes", async () => {
    const { specs, calls } = await setup();
    expect([...calls.values()].flat().length).toBeGreaterThan(10);
    expect(contractProblems(specs, calls)).toEqual([]);
  });

  it("walks every tool and reaches the follow-up routes of the tools that chain reads", async () => {
    const { calls } = await setup();
    const silent = registry
      .map((t) => t.name)
      .filter((name) => !NO_UPSTREAM.has(name))
      .filter((name) => (calls.get(name) ?? []).length === 0);
    expect(silent).toEqual([]);
    for (const [tool, paths] of Object.entries(FOLLOW_UPS)) {
      const seen = new Set((calls.get(tool) ?? []).map((c) => c.path));
      expect({ tool, missing: paths.filter((p) => !seen.has(p)) }).toEqual({
        tool,
        missing: [],
      });
    }
  });

  it("fails and names the tool when a follow-up route is removed", async () => {
    const { specs, calls } = await setup();
    const mutated = structuredClone(specs["task-store"]);
    const template = findOperation(mutated, "/prs/p1")?.template as string;
    expect(template).toBeDefined();
    delete mutated.paths[template];
    const problems = contractProblems(
      { ...specs, "task-store": mutated },
      calls,
    );
    expect(
      problems.some((p) => p.startsWith("pr_get:") && p.includes("/prs/p1")),
    ).toBe(true);
  });

  it("fails and names the tool when a row field is not in any response schema", async () => {
    const { specs, calls } = await setup();
    const tool = registry.find((t) => t.name === "tasks_list") as ToolModule;
    expect(tool.rowFields?.length).toBeGreaterThan(0);
    const mutated = {
      ...tool,
      rowFields: [...(tool.rowFields ?? []), "notAField"],
    };
    expect(contractProblems(specs, calls, [mutated])).toEqual([
      'tasks_list: row field "notAField" is not in the response schema of any route the tool calls',
    ]);
  });

  it("fails and names the tool when a parameter it uses is removed from the API description", async () => {
    const { specs, calls } = await setup();
    const tool = "tasks_list";
    const call = (calls.get(tool) ?? []).find(
      (c) => c.upstream === "task-store" && c.params.length > 0,
    ) as Call;
    expect(call).toBeDefined();
    const param = call.params[0] as string;
    const mutated = structuredClone(specs["task-store"]);
    const op = findOperation(mutated, call.path)?.op as Json;
    op.parameters = op.parameters.filter(
      (p: Json) => !(p.in === "query" && p.name === param),
    );
    const problems = contractProblems(
      { ...specs, "task-store": mutated },
      calls,
    );
    expect(
      problems.some(
        (p) => p.startsWith(`${tool}:`) && p.includes(`"${param}"`),
      ),
    ).toBe(true);
  });

  it("fails and names the tool when a route it calls is removed", async () => {
    const { specs, calls } = await setup();
    const call = (calls.get("tasks_list") ?? [])[0] as Call;
    const mutated = structuredClone(specs[call.upstream]);
    delete mutated.paths[findOperation(mutated, call.path)?.template as string];
    const problems = contractProblems(
      { ...specs, [call.upstream]: mutated },
      calls,
    );
    expect(
      problems.some(
        (p) => p.startsWith("tasks_list:") && p.includes(call.path),
      ),
    ).toBe(true);
  });
});

// ─── Admin chat API ──────────────────────────────────────────────────────────

/** The description shipped with the admin package version this repo pins. */
function adminChatSpec(): ChatSpec {
  const doc = JSON.parse(
    readFileSync(
      Bun.resolveSync(
        "@app-vitals/agent-admin/openapi.platform.json",
        join(ROOT, "admin"),
      ),
      "utf8",
    ),
  ) as Json;
  return { paths: doc.paths ?? {}, schemas: doc.components?.schemas ?? {} };
}

interface ChatSpec {
  /** Path template -> lower-case method -> operation. */
  paths: Record<string, Json>;
  schemas: Record<string, Json>;
}

interface ChatCall {
  method: string;
  path: string;
  query: string[];
  headers: string[];
  body?: unknown;
}

/** Answers that let every client method and tool run to the end. */
const CHAT_REPLY = {
  thread: { id: "thread-1" },
  message: {
    id: "msg-1",
    role: "assistant",
    attachment: { filename: "report.txt", size: 2 },
    state: { state: "replied" },
  },
  reply: { id: "msg-2" },
};

function recordingChatClient(calls: ChatCall[]): ChatClient {
  const fetchImpl = (async (url: string | URL, init: RequestInit) => {
    const u = new URL(url);
    calls.push({
      method: String(init.method),
      path: u.pathname,
      query: [...new Set(u.searchParams.keys())],
      headers: Object.keys(init.headers as Record<string, string>),
      ...(init.body === undefined
        ? {}
        : { body: JSON.parse(String(init.body)) }),
    });
    return new Response(JSON.stringify(CHAT_REPLY), { status: 200 });
  }) as unknown as typeof fetch;
  return new ChatClient({
    baseUrl: "http://admin.test",
    key: "contract-chat-key",
    fetchImpl,
  });
}

// `Required<>` makes a new optional field a type error until it is sent here.
const PERSON: Required<ChatPerson> = {
  email: "sam@example.com",
  name: "Sam Lee",
};
const FILE: Required<ChatInlineFile> = {
  name: "spec.md",
  text: "# Spec",
  contentBase64: "IyBTcGVj",
};
const SEND: Required<ChatSendBody> = {
  text: "Is the release blocked?",
  clientRequestId: "request-1",
  file: FILE,
};
const START: Required<ChatStartBody> = { ...SEND, title: "Release status" };
const LIST: Required<ChatThreadListQuery> = {
  q: "release",
  activitySince: "2026-01-01T00:00:00.000Z",
  cursor: "c1",
  limit: 5,
};
const PAGE: Required<ChatThreadPageQuery> = { cursor: "c1", limit: 5 };

/** One maximal call per ChatClient method; a method without one fails. */
const CLIENT_CALLS: Record<string, (c: ChatClient) => Promise<unknown>> = {
  waitForReply: (c) =>
    c.waitForReply(
      PERSON,
      { agentId: "a1", threadId: "t1", messageId: "m1" },
      0,
    ),
  listAgents: (c) => c.listAgents(PERSON),
  listThreads: (c) => c.listThreads(PERSON, "a1", LIST),
  startThread: (c) => c.startThread(PERSON, "a1", START),
  getThread: (c) => c.getThread(PERSON, "a1", "t1", PAGE),
  renameThread: (c) => c.renameThread(PERSON, "a1", "t1", "New title"),
  send: (c) => c.send(PERSON, "a1", "t1", SEND),
  getMessage: (c) => c.getMessage(PERSON, "a1", "t1", "m1"),
  cancel: (c) => c.cancel(PERSON, "a1", "t1", "m1"),
  getAttachment: (c) => c.getAttachment(PERSON, "a1", "t1", "m1"),
};

/** Extra inputs that make a chat tool send a different request or body. */
const CHAT_EXTRA_INPUTS: Record<string, readonly Record<string, unknown>[]> = {
  chat_threads_list: [{ agentId: "a1", ...LIST }],
  chat_thread_get: [{ agentId: "a1", threadId: "t1", ...PAGE }],
  chat_send: [
    { agentId: "a1", title: "With a file", wait: 0, ...SEND },
    { agentId: "a1", threadId: "t1", wait: 0, ...SEND },
  ],
};

async function recordChatCalls(): Promise<Map<string, ChatCall[]>> {
  const out = new Map<string, ChatCall[]>();
  const record = async (
    label: string,
    run: (client: ChatClient) => Promise<unknown>,
  ) => {
    const calls = out.get(label) ?? [];
    out.set(label, calls);
    await run(recordingChatClient(calls));
  };
  for (const [name, run] of Object.entries(CLIENT_CALLS))
    await record(`ChatClient.${name}`, run);
  for (const tool of chatRegistry) {
    for (const input of [
      tool.exampleInput ?? {},
      ...(CHAT_EXTRA_INPUTS[tool.name] ?? []),
    ]) {
      await record(tool.name, (chat) =>
        tool.handler(tool.inputSchema.parse(input), {
          chat,
          person: PERSON,
          now: () => new Date("2026-01-01T00:00:00Z"),
        }),
      );
    }
  }
  return out;
}

/** ChatClient methods that have no contract entry. */
const uncontracted = (methods: readonly string[]): string[] =>
  methods.filter((name) => !(name in CLIENT_CALLS));

const clientMethods = (): string[] =>
  Object.getOwnPropertyNames(ChatClient.prototype).filter(
    (name) => name !== "constructor",
  );

const jsonType = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return Number.isInteger(value) ? "integer" : typeof value;
};

/**
 * Check a sent value against a request schema. Stricter than the server, which
 * ignores unknown fields: an undescribed field means the two sides drifted. A
 * schema this cannot read (a union, or no type) is a problem, never a pass.
 */
function bodyProblems(
  spec: ChatSpec,
  schema: Json,
  value: unknown,
  at = "",
): string[] {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.split("/").pop() as string;
    return bodyProblems(spec, spec.schemas[name] ?? {}, value, at);
  }
  const where = at ? `body field "${at}"` : "body";
  const types: string[] = [schema.type ?? []].flat();
  if (types.length === 0 || schema.allOf || schema.anyOf || schema.oneOf)
    return [`${where} uses a schema this check cannot verify`];
  const actual = jsonType(value);
  if (
    !types.includes(actual) &&
    !(actual === "integer" && types.includes("number"))
  )
    return [`${where} is ${actual}, described as ${types.join(" | ")}`];
  if (schema.enum && !schema.enum.includes(value))
    return [`${where} is not one of the described values`];
  const child = (key: string) => (at ? `${at}.${key}` : key);
  if (actual === "array")
    return (value as unknown[]).flatMap((v, i) =>
      bodyProblems(spec, schema.items ?? {}, v, child(String(i))),
    );
  if (actual !== "object") return [];
  const sent = value as Json;
  const out: string[] = [];
  for (const key of schema.required ?? []) {
    if (!(key in sent))
      out.push(`required body field "${child(key)}" is not sent`);
  }
  for (const [key, v] of Object.entries(sent)) {
    const property = schema.properties?.[key];
    if (property) out.push(...bodyProblems(spec, property, v, child(key)));
    else out.push(`body field "${child(key)}" is not described`);
  }
  return out;
}

function callProblems(spec: ChatSpec, call: ChatCall): string[] {
  const template = spec.paths[call.path]
    ? call.path
    : Object.keys(spec.paths).find(
        (t) => t.includes("{") && templateRegex(t).test(call.path),
      );
  if (!template)
    return [`path ${call.path} is not in the admin API description`];
  const op = spec.paths[template]?.[call.method.toLowerCase()];
  if (!op) return [`method ${call.method} is not described for ${template}`];
  const route = `${call.method} ${template}`;
  const out: string[] = [];
  const params: Json[] = op.parameters ?? [];
  const known = queryNames(op);
  for (const name of call.query) {
    if (!known.has(name))
      out.push(`query parameter "${name}" is not accepted by ${route}`);
  }
  const headers = params.filter((h) => h.in === "header");
  for (const h of headers) {
    if (h.required && !call.headers.includes(h.name))
      out.push(`required header "${h.name}" of ${route} is not sent`);
  }
  for (const name of call.headers) {
    if (name.startsWith("x-") && !headers.some((h) => h.name === name))
      out.push(`header "${name}" is not described for ${route}`);
  }
  const schema = op.requestBody?.content?.["application/json"]?.schema;
  if (call.body === undefined) {
    if (op.requestBody) out.push(`sends no body, but ${route} describes one`);
  } else if (!schema) {
    out.push(`sends a body, but ${route} describes none`);
  } else {
    out.push(...bodyProblems(spec, schema, call.body));
  }
  return out;
}

/** One problem string per mismatch, each starting with the caller's name. */
export function chatContractProblems(
  spec: ChatSpec,
  calls: Map<string, ChatCall[]>,
): string[] {
  return [...calls].flatMap(([label, made]) =>
    made.flatMap((call) =>
      callProblems(spec, call).map((problem) => `${label}: ${problem}`),
    ),
  );
}

describe("chat client to admin API contract", () => {
  const problemsWith = async (mutate: (spec: ChatSpec) => void) => {
    const spec = structuredClone(adminChatSpec());
    mutate(spec);
    return chatContractProblems(spec, await recordChatCalls());
  };
  const THREAD = "/chat-api/agents/{agentId}/threads/{threadId}";

  it("has a contract entry for every ChatClient method", () => {
    expect(clientMethods().length).toBeGreaterThan(0);
    expect(uncontracted(clientMethods())).toEqual([]);
    // Nothing callable hides on the instance, outside the prototype.
    const own = Object.values(recordingChatClient([]));
    expect(own.filter((v) => typeof v === "function")).toEqual([]);
  });

  it("reports a ChatClient method that has no contract entry", () => {
    expect(uncontracted([...clientMethods(), "deleteThread"])).toEqual([
      "deleteThread",
    ]);
  });

  it("every method and tool sends what the pinned admin description says", async () => {
    const calls = await recordChatCalls();
    for (const [label, made] of calls)
      expect({ label, sent: made.length > 0 }).toEqual({ label, sent: true });
    expect(chatContractProblems(adminChatSpec(), calls)).toEqual([]);
  });

  it("reaches every allow-listed route, and each is described", async () => {
    const spec = adminChatSpec();
    const made = [...(await recordChatCalls()).values()].flat();
    for (const route of CHAT_API_ROUTES) {
      expect(
        spec.paths[route.path]?.[route.method.toLowerCase()],
      ).toBeDefined();
      expect({
        route,
        called: made.some(
          (c) =>
            c.method === route.method && templateRegex(route.path).test(c.path),
        ),
      }).toEqual({ route, called: true });
    }
  });

  it("fails on a method the description does not have", async () => {
    const problems = await problemsWith((spec) => {
      const item = spec.paths[THREAD] as Json;
      item.put = item.patch;
      delete item.patch;
    });
    expect(problems).toContain(
      `ChatClient.renameThread: method PATCH is not described for ${THREAD}`,
    );
  });

  it("fails on a path the description does not have", async () => {
    const path = `${THREAD}/messages/{messageId}/cancel`;
    const problems = await problemsWith((spec) => {
      spec.paths[`${THREAD}/messages/{messageId}/stop`] = spec.paths[
        path
      ] as Json;
      delete spec.paths[path];
    });
    expect(problems).toContain(
      "ChatClient.cancel: path /chat-api/agents/a1/threads/t1/messages/m1/cancel is not in the admin API description",
    );
  });

  it("fails on a body field the description does not have, nested ones too", async () => {
    const problems = await problemsWith((spec) => {
      delete (spec.schemas.ChatApiRenameBody as Json).properties.title;
      delete (spec.schemas.ChatApiFile as Json).properties.contentBase64;
    });
    expect(problems).toContain(
      'ChatClient.renameThread: body field "title" is not described',
    );
    expect(problems).toContain(
      'chat_send: body field "file.contentBase64" is not described',
    );
  });

  it("fails on a body field of the wrong type", async () => {
    const problems = await problemsWith((spec) => {
      (spec.schemas.ChatApiSendBody as Json).properties.text.type = "number";
    });
    expect(problems).toContain(
      'ChatClient.send: body field "text" is string, described as number',
    );
  });

  it("fails when a field the description requires is not sent", async () => {
    const problems = await problemsWith((spec) => {
      (spec.schemas.ChatApiFile as Json).required = ["name", "mimeType"];
    });
    expect(problems).toContain(
      'ChatClient.startThread: required body field "file.mimeType" is not sent',
    );
  });

  it("fails when a body is sent where none is described, or the reverse", async () => {
    const send = `${THREAD}/messages`;
    const cancel = `${THREAD}/messages/{messageId}/cancel`;
    const problems = await problemsWith((spec) => {
      (spec.paths[cancel] as Json).post.requestBody = (
        spec.paths[send] as Json
      ).post.requestBody;
      delete (spec.paths[send] as Json).post.requestBody;
    });
    expect(problems).toContain(
      `ChatClient.cancel: sends no body, but POST ${cancel} describes one`,
    );
    expect(problems).toContain(
      `ChatClient.send: sends a body, but POST ${send} describes none`,
    );
  });

  it("fails on a body schema it cannot check rather than passing it", async () => {
    const problems = await problemsWith((spec) => {
      spec.schemas.ChatApiRenameBody = { oneOf: [{ type: "object" }] };
    });
    expect(problems).toContain(
      "ChatClient.renameThread: body uses a schema this check cannot verify",
    );
  });

  it("fails on an unknown query parameter or a missing required header", async () => {
    const list = "/chat-api/agents/{agentId}/threads";
    const problems = await problemsWith((spec) => {
      const op = (spec.paths[list] as Json).get;
      op.parameters = [
        ...op.parameters.filter((p: Json) => p.name !== "q"),
        { in: "header", name: "x-chat-new-header", required: true },
      ];
    });
    expect(problems).toContain(
      `ChatClient.listThreads: query parameter "q" is not accepted by GET ${list}`,
    );
    expect(problems).toContain(
      `ChatClient.listThreads: required header "x-chat-new-header" of GET ${list} is not sent`,
    );
  });
});
