import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { MetricsReader, TaskStoreReader } from "../upstream/upstream-reader.ts";
import { ToolInputError } from "./errors.ts";
import { echoTool } from "./fixture-tool.ts";
import snapshot from "./registry.snapshot.json" with { type: "json" };
import {
  defineTool,
  registry,
  type ToolContext,
  type ToolModule,
} from "./registry.ts";

function recordingContext(): { ctx: ToolContext; methods: string[] } {
  const methods: string[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return {
    methods,
    ctx: {
      taskStore: new TaskStoreReader({
        baseUrl: "http://ts",
        token: "t",
        fetchImpl,
      }),
      metrics: new MetricsReader({
        baseUrl: "http://m",
        token: "t",
        fetchImpl,
      }),
      now: () => new Date("2026-01-01T00:00:00Z"),
    },
  };
}

describe("tool registry", () => {
  it("matches the checked-in name snapshot", () => {
    expect(registry.map((t) => t.name).sort()).toEqual([...snapshot].sort());
  });

  it("has unique names and read-only hints on every tool", () => {
    const names = registry.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const tool of registry) expect(tool.readOnlyHint).toBe(true);
  });

  it("walks every handler and issues only GET requests", async () => {
    for (const tool of [...registry, echoTool]) {
      const { ctx, methods } = recordingContext();
      const args = tool.inputSchema.parse(tool.exampleInput ?? {});
      try {
        await (tool as ToolModule).handler(args, ctx);
      } catch (err) {
        // An empty upstream may legitimately mean "not found" for a lookup tool.
        if (!(err instanceof ToolInputError)) throw err;
      }
      for (const m of methods) expect(m).toBe("GET");
    }
    const { ctx, methods } = recordingContext();
    await echoTool.handler({ id: "t1" }, ctx);
    expect(methods).toEqual(["GET"]);
  });

  it("defineTool returns the module unchanged", () => {
    const tool = defineTool({
      name: "x",
      description: "d",
      inputSchema: z.object({}),
      readOnlyHint: true,
      handler: async () => null,
    });
    expect(tool.name).toBe("x");
  });
});
