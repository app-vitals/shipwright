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
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeContext } from "./testing.ts";
import { ToolInputError } from "./tools/errors.ts";
import { registry, type ToolModule } from "./tools/registry.ts";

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
  // pr_get resolves its id here; the blocked PR (o/r#2) matches no listed task,
  // so blocked_overview looks up its linked task and its open block episode.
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
  // A finding id makes pr_get read /review-findings for its outcome.
  "/prs/p1/review-passes": {
    passes: [{ passKey: "k1", findings: [{ id: "f1" }] }],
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
  pr_get: [
    "/prs",
    "/prs/p1",
    "/prs/p1/ci-results",
    "/prs/p1/review-passes",
    "/prs/p1/events",
    "/tasks/t1",
    "/review-findings",
  ],
  task_get: ["/tasks/t1", "/tasks/t1/events", "/block-episodes", "/prs"],
  session_get: ["/sessions/my-session", "/tasks", "/prs", "/sessions"],
  blocked_overview: [
    "/tasks",
    "/prs",
    "/block-episodes",
    "/block-episodes/summary",
  ],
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
    // blocked_overview looks up the linked task of a PR no listed task matches.
    expect(
      (calls.get("blocked_overview") ?? []).some(
        (c) => c.path === "/tasks" && c.params.includes("pr"),
      ),
    ).toBe(true);
  });

  it("fails and names the tool when a follow-up route is removed", async () => {
    const { specs, calls } = await setup();
    const mutated = structuredClone(specs["task-store"]);
    const template = findOperation(mutated, "/prs/p1/review-passes")
      ?.template as string;
    expect(template).toBeDefined();
    delete mutated.paths[template];
    const problems = contractProblems(
      { ...specs, "task-store": mutated },
      calls,
    );
    expect(
      problems.some(
        (p) => p.startsWith("pr_get:") && p.includes("/prs/p1/review-passes"),
      ),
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
