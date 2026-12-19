import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  spyOn,
} from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { type CreateMcpServerOptions, createMcpServer } from "./mcp-server.ts";
import { fakeContext } from "./testing.ts";
import { echoTool } from "./tools/fixture-tool.ts";
import snapshot from "./tools/registry.snapshot.json" with { type: "json" };
import { defineTool } from "./tools/registry.ts";

async function connect(options: CreateMcpServerOptions = {}) {
  const server = createMcpServer(options);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function callText(result: Record<string, unknown>): string {
  return (result.content as { type: string; text: string }[])
    .map((c) => c.text)
    .join("");
}

describe("MCP server tools/list", () => {
  it("lists exactly the registry's tools, each read-only, matching the name snapshot", async () => {
    const { client, close } = await connect();

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...snapshot].sort());
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);

    await close();
  });

  it("publishes the input schema, so defaulted fields are not required", async () => {
    const { client, close } = await connect({ tools: [echoTool] });

    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === echoTool.name)?.inputSchema;
    expect(schema?.properties).toHaveProperty("id");
    expect(schema?.required ?? []).not.toContain("id");

    await close();
  });
});

describe("MCP server tools/call errors", () => {
  let errorSpy: Mock<typeof console.error>;
  beforeEach(() => {
    errorSpy = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  it("returns only a generic message when a handler throws", async () => {
    const throwingTool = defineTool({
      name: "fixture_throws",
      description: "Test fixture: always throws.",
      inputSchema: z.object({}),
      readOnlyHint: true,
      handler: async () => {
        throw new Error("secret-host.internal");
      },
    });
    const fetchImpl = (async () =>
      new Response("{}")) as unknown as typeof fetch;
    const { client, close } = await connect({
      tools: [throwingTool],
      context: fakeContext(fetchImpl),
    });

    const result = await client.callTool({
      name: throwingTool.name,
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(callText(result)).toBe(`Tool ${throwingTool.name} failed`);
    expect(errorSpy).toHaveBeenCalled();

    await close();
  });

  it("surfaces the upstream error message when upstream answers 500", async () => {
    const fetchImpl = (async () =>
      new Response("secret-host.internal stack trace", {
        status: 500,
      })) as unknown as typeof fetch;
    const { client, close } = await connect({
      tools: [echoTool],
      context: fakeContext(fetchImpl),
    });

    const result = await client.callTool({
      name: echoTool.name,
      arguments: { id: "t1" },
    });
    expect(result.isError).toBe(true);
    expect(callText(result)).toBe("task-store upstream returned status 500");

    await close();
  });
});
