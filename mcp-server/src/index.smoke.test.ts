import { describe, expect, it } from "bun:test";
import { createApp } from "./index.js";
import snapshot from "./tools/registry.snapshot.json" with { type: "json" };

const TEST_TOKEN = "test-mcp-server-token";
const app = createApp({ token: TEST_TOKEN });

describe("mcp-server", () => {
  it("exports an app", () => {
    expect(app).toBeDefined();
    expect(typeof app).toBe("object");
  });

  it("responds to a health check", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
  });

  it("GET /mcp/tools lists exactly the registry's tools", async () => {
    const res = await app.request("/mcp/tools", {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tools: Array<{ name: string }> };
    expect(body.tools.map((t) => t.name).sort()).toEqual([...snapshot].sort());
  });
});
