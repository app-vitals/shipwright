import { describe, expect, it } from "bun:test";
import { generatedTools } from "./generated-tools.ts";

describe("generatedTools", () => {
  it("emits one tool per OpenAPI operation (38 total)", () => {
    // 32 pre-SESH-2.2 + sessions_list (GET /sessions) + sessions_get
    // (GET /sessions/{slug}) + sessions_update (PATCH /sessions/{slug}, SESH-3.1)
    // + prs_census (POST /prs/census) + prs_cursor (GET /prs/census/cursor, POM-1.1)
    // + tasks_unblock (POST /tasks/{id}/unblock, UNB-1.1).
    expect(generatedTools).toHaveLength(38);
  });

  it("has unique tool names", () => {
    const names = generatedTools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("names every tool in snake_case", () => {
    for (const tool of generatedTools) {
      expect(tool.name).toMatch(/^[a-z]+(_[a-z]+)*$/);
    }
  });

  it("derives tasks_list with the correct description and query params", () => {
    const tool = generatedTools.find((t) => t.name === "tasks_list");
    expect(tool).toBeDefined();
    expect(tool?.description).toBe("List tasks");
    expect(tool?.method).toBe("GET");
    expect(tool?.pathTemplate).toBe("/tasks");
    expect(tool?.hasBody).toBe(false);
    // Query params are surfaced in the input schema but not required.
    expect(tool?.inputSchema.properties).toHaveProperty("status");
    expect(tool?.inputSchema.properties).toHaveProperty("state");
    expect(tool?.inputSchema.required).toHaveLength(0);
    expect(tool?.queryParams).toContain("status");
  });

  it("surfaces the ciChecked query param on prs_list", () => {
    const tool = generatedTools.find((t) => t.name === "prs_list");
    expect(tool?.inputSchema.properties).toHaveProperty("ciChecked");
    expect(tool?.queryParams).toContain("ciChecked");
    expect(tool?.inputSchema.required ?? []).not.toContain("ciChecked");
  });

  it("marks the id path param as required on tasks_claim", () => {
    const tool = generatedTools.find((t) => t.name === "tasks_claim");
    expect(tool).toBeDefined();
    expect(tool?.method).toBe("POST");
    expect(tool?.pathTemplate).toBe("/tasks/{id}/claim");
    expect(tool?.pathParams).toEqual(["id"]);
    expect(tool?.inputSchema.properties).toHaveProperty("id");
    expect(tool?.inputSchema.required).toContain("id");
    // requestBody (ClaimBody) is optional so its fields are surfaced but not required.
    expect(tool?.hasBody).toBe(true);
    expect(tool?.inputSchema.properties).toHaveProperty("claimedBy");
    expect(tool?.inputSchema.required).not.toContain("claimedBy");
  });

  it("inlines a required requestBody's required fields (prs_claim)", () => {
    const tool = generatedTools.find((t) => t.name === "prs_claim");
    expect(tool).toBeDefined();
    expect(tool?.method).toBe("POST");
    expect(tool?.hasBody).toBe(true);
    // ClaimPrBody requires repo, prNumber, commitSha.
    expect(tool?.inputSchema.properties).toHaveProperty("repo");
    expect(tool?.inputSchema.required).toEqual(
      expect.arrayContaining(["repo", "prNumber", "commitSha"]),
    );
  });

  it("derives create/get/update/delete verbs for the tasks resource", () => {
    const names = generatedTools.map((t) => t.name);
    expect(names).toContain("tasks_create");
    expect(names).toContain("tasks_get");
    expect(names).toContain("tasks_update");
    expect(names).toContain("tasks_delete");
  });

  it("gives every tool a valid object input schema", () => {
    for (const tool of generatedTools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.inputSchema.properties).toBe("object");
      expect(Array.isArray(tool.inputSchema.required)).toBe(true);
      expect(typeof tool.description).toBe("string");
      expect(tool.description.length).toBeGreaterThan(0);
    }
  });

  it("tasks_bulk has a usable array-body inputSchema", () => {
    const tool = generatedTools.find((t) => t.name === "tasks_bulk");
    expect(tool).toBeDefined();
    expect(tool?.hasBody).toBe(true);
    expect(tool?.hasArrayBody).toBe(true);
    // items property must be present and typed as array
    expect(tool?.inputSchema.properties).toHaveProperty("items");
    const itemsProp = tool?.inputSchema.properties.items as Record<
      string,
      unknown
    >;
    expect(itemsProp?.type).toBe("array");
    // the spec's requestBody has no required:true, so items is optional
    // but the property must be present and well-typed
    expect(tool?.inputSchema.required).not.toContain("items");
  });
});
