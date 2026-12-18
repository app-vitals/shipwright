import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { generatedTools } from "./generated-tools.ts";
import { createMcpServer } from "./mcp-server.ts";
import { allowedTools, EXCLUDED_TOOLS } from "./tool-allowlist.ts";

const ALLOWED_TOOL_NAMES = [
  "tasks_list",
  "tasks_create",
  "tasks_bulk",
  "tasks_distinct",
  "tasks_get",
  "tasks_update",
  "prs_list",
  "prs_get",
  "prs_update",
  "prs_cursor",
  "sessions_list",
  "sessions_get",
] as const;

describe("allowedTools", () => {
  it("returns only the 12 agreed tools", () => {
    const result = allowedTools(generatedTools);
    expect(result).toHaveLength(12);
  });

  it("excludes all EXCLUDED_TOOLS names", () => {
    const result = allowedTools(generatedTools);
    const resultNames = result.map((t) => t.name);
    for (const excluded of EXCLUDED_TOOLS) {
      expect(resultNames).not.toContain(excluded);
    }
  });

  it("stays stable across regeneration — given all 38 generatedTools, only 12 come back", () => {
    // This is the "across regeneration" invariant:
    // even if generate:mcp-tools emits all 38 ops, only the 12 allowed ones are exposed.
    expect(generatedTools).toHaveLength(38);
    const result = allowedTools(generatedTools);
    expect(result).toHaveLength(12);
    const resultNames = result.map((t) => t.name);
    for (const name of ALLOWED_TOOL_NAMES) {
      expect(resultNames).toContain(name);
    }
  });

  it("returns tools with the exact agreed names", () => {
    const result = allowedTools(generatedTools);
    const resultNames = result.map((t) => t.name).sort();
    expect(resultNames).toEqual([...ALLOWED_TOOL_NAMES].sort());
  });
});

describe("createMcpServer lists only allowed tools", () => {
  it("tools/list returns exactly 12 names and none are in EXCLUDED_TOOLS", async () => {
    const server = createMcpServer({
      config: { baseUrl: "http://localhost:3002", token: "test-token" },
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();

    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    expect(tools.length).toBe(12);
    for (const excluded of EXCLUDED_TOOLS) {
      expect(names).not.toContain(excluded);
    }

    await client.close();
    await server.close();
  });
});

describe("review-pass routes stay off the MCP surface (quality-recording-2.1)", () => {
  it("excludes both POST and GET /prs/{id}/review-passes", async () => {
    const spec = (await Bun.file(
      new URL("../../task-store/openapi.json", import.meta.url),
    ).json()) as { paths: Record<string, Record<string, unknown>> };
    const ops = spec.paths["/prs/{id}/review-passes"] ?? {};
    expect(Object.keys(ops).sort()).toEqual(["get", "post"]);

    // generate-mcp-tools names a trailing action segment <resource>_<slug>.
    const tools = Object.keys(ops).map((method) => ({
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "prs_review_passes",
      method: method.toUpperCase(),
      pathTemplate: "/prs/{id}/review-passes",
    }));
    expect(EXCLUDED_TOOLS).toContain("prs_review_passes");
    expect(allowedTools(tools)).toEqual([]);
  });

  it("excludes the review-id write (quality-recording-6.1)", async () => {
    const spec = (await Bun.file(
      new URL("../../task-store/openapi.json", import.meta.url),
    ).json()) as { paths: Record<string, Record<string, unknown>> };
    const ops =
      spec.paths["/prs/{id}/review-passes/{passKey}/github-review-id"] ?? {};
    expect(Object.keys(ops)).toEqual(["put"]);
    // generate-mcp-tools names a trailing action segment <resource>_<slug>.
    expect(EXCLUDED_TOOLS).toContain("prs_github_review_id");
  });

  it("excludes the CI results read (pipeline-friction-2.2)", () => {
    expect(EXCLUDED_TOOLS).toContain("prs_ci_results");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "prs_ci_results",
      method: "GET",
      pathTemplate: "/prs/{id}/ci-results",
    };
    expect(allowedTools([tool])).toEqual([]);
  });

  it("keeps the block-episode routes off the MCP surface", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const spec = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../../task-store/openapi.json"),
        "utf8",
      ),
    ) as { paths: Record<string, Record<string, unknown>> };
    const paths = Object.keys(spec.paths).filter((p) =>
      p.startsWith("/block-episodes"),
    );
    expect(paths.sort()).toEqual([
      "/block-episodes",
      "/block-episodes/summary",
    ]);
    const tools = [
      { name: "block-episodes_list" },
      { name: "block-episodes_summary" },
    ].map((t) => ({
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      ...t,
    }));
    expect(allowedTools(tools)).toEqual([]);
    expect(allowedTools(generatedTools).map((t) => t.name)).not.toEqual(
      expect.arrayContaining(["block-episodes_list"]),
    );
  });
});

describe("CI result reads stay off the MCP surface (pipeline-friction-3.2)", () => {
  const readTools = [
    { name: "ci-results_list", pathTemplate: "/ci-results" },
    { name: "ci-results_summary", pathTemplate: "/ci-results/summary" },
  ] as const;

  it("excludes the list and summary tools from the allowlist", () => {
    for (const { name, pathTemplate } of readTools) {
      expect(EXCLUDED_TOOLS).toContain(name);
      const tool = {
        ...(generatedTools[0] as (typeof generatedTools)[number]),
        name,
        method: "GET",
        pathTemplate,
      };
      expect(allowedTools([tool])).toEqual([]);
    }
  });

  it("exposes no /ci-results route in the allowed tool list", () => {
    const allowed = allowedTools(generatedTools);
    expect(
      allowed.filter((t) => t.pathTemplate.startsWith("/ci-results")),
    ).toEqual([]);
    expect(allowed.map((t) => t.name)).not.toContain("ci-results_list");
    expect(allowed.map((t) => t.name)).not.toContain("ci-results_summary");
  });
});

describe("gate event list stays off the MCP surface (adherence-reasons-3.5)", () => {
  it("excludes the list tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("gate-events_list");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "gate-events_list",
      method: "GET",
      pathTemplate: "/gate-events",
    };
    expect(allowedTools([tool])).toEqual([]);
  });
});

describe("review finding list stays off the MCP surface (metrics-quality-tab-6.3)", () => {
  it("excludes the list tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("review-findings_list");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "review-findings_list",
      method: "GET",
      pathTemplate: "/review-findings",
    };
    expect(allowedTools([tool])).toEqual([]);
  });

  it("exposes no /review-findings route in the allowed tool list", () => {
    const allowed = allowedTools(generatedTools);
    expect(
      allowed.filter((t) => t.pathTemplate.startsWith("/review-findings")),
    ).toEqual([]);
    expect(allowed.map((t) => t.name)).not.toContain("review-findings_list");
  });
});

describe("advisory sibling finding list stays off the MCP surface", () => {
  it("excludes the list tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("review-findings_advisory_siblings");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "review-findings_advisory_siblings",
      method: "GET",
      pathTemplate: "/review-findings/advisory-siblings",
    };
    expect(allowedTools([tool])).toEqual([]);
  });
});

describe("review-pass sibling usage list stays off the MCP surface", () => {
  it("excludes the list tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("review-passes_sibling_usage");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "review-passes_sibling_usage",
      method: "GET",
      pathTemplate: "/review-passes/sibling-usage",
    };
    expect(allowedTools([tool])).toEqual([]);
  });
});

describe("verification-check summary stays off the MCP surface (metrics-quality-tab 4.2)", () => {
  it("excludes the summary tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("verification-checks_summary");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "verification-checks_summary",
      method: "GET",
      pathTemplate: "/verification-checks/summary",
    };
    expect(allowedTools([tool])).toEqual([]);
  });

  it("exposes no /verification-checks/summary route in the allowed tool list", () => {
    const allowed = allowedTools(generatedTools);
    expect(
      allowed.filter((t) =>
        t.pathTemplate.startsWith("/verification-checks/summary"),
      ),
    ).toEqual([]);
  });
});

describe("task summary reads stay off the MCP surface (metrics-quality-tab-4.1)", () => {
  const name = "task-summaries_edited_after_planning";

  it("excludes the edited-after-planning tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain(name);
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name,
      method: "GET",
      pathTemplate: "/task-summaries/edited-after-planning",
    };
    expect(allowedTools([tool])).toEqual([]);
  });

  it("documents the route in the spec and exposes no /task-summaries tool", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const spec = JSON.parse(
      readFileSync(
        join(import.meta.dir, "../../task-store/openapi.json"),
        "utf8",
      ),
    ) as { paths: Record<string, unknown> };
    expect(
      Object.keys(spec.paths).filter((p) => p.startsWith("/task-summaries")),
    ).toEqual(["/task-summaries/edited-after-planning"]);
    const allowed = allowedTools(generatedTools);
    expect(
      allowed.filter((t) => t.pathTemplate.startsWith("/task-summaries")),
    ).toEqual([]);
    expect(allowed.map((t) => t.name)).not.toContain(name);
  });
});

describe("review-pass summary stays off the MCP surface (metrics-quality-tab-4.3)", () => {
  it("excludes the summary tool from the allowlist", () => {
    expect(EXCLUDED_TOOLS).toContain("review-passes_summary");
    const tool = {
      ...(generatedTools[0] as (typeof generatedTools)[number]),
      name: "review-passes_summary",
      method: "GET",
      pathTemplate: "/review-passes/summary",
    };
    expect(allowedTools([tool])).toEqual([]);
  });

  it("exposes no /review-passes route in the allowed tool list", () => {
    const allowed = allowedTools(generatedTools);
    expect(
      allowed.filter((t) => t.pathTemplate.startsWith("/review-passes")),
    ).toEqual([]);
  });

  it("documents the route in the task-store spec", async () => {
    const spec = (await Bun.file(
      new URL("../../task-store/openapi.json", import.meta.url),
    ).json()) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(spec.paths["/review-passes/summary"] ?? {})).toEqual([
      "get",
    ]);
  });
});
