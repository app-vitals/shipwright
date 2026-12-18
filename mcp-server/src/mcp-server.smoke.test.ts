import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./mcp-server.ts";
import snapshot from "./tools/registry.snapshot.json" with { type: "json" };

describe("MCP server tools/list", () => {
  it("lists exactly the registry's tools, each read-only, matching the name snapshot", async () => {
    const server = createMcpServer();
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...snapshot].sort());
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);

    await client.close();
    await server.close();
  });
});
