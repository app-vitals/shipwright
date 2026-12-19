/**
 * Unit tests for the pure rendering in generate-mcp-docs.ts, plus a check that
 * the checked-in docs/mcp-tools.md matches the registry.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  echoTool,
  noopTool,
  richTool,
} from "../mcp-server/src/tools/fixture-tool.ts";
import { registry } from "../mcp-server/src/tools/registry.ts";
import { renderMcpToolsDoc } from "./generate-mcp-docs.ts";

const rich = richTool;

describe("renderMcpToolsDoc", () => {
  test("has a GENERATED FILE header", () => {
    expect(renderMcpToolsDoc([echoTool])).toMatch(/GENERATED FILE/);
  });

  test("renders name, description, row fields and example question", () => {
    const doc = renderMcpToolsDoc([rich]);
    expect(doc).toContain("## `tasks_summary`");
    expect(doc).toContain("Count tasks by status.");
    expect(doc).toContain("`status`, `count`");
    expect(doc).toContain("How many tasks are blocked this week?");
  });

  test("renders inputs with required/optional, enum and default", () => {
    const doc = renderMcpToolsDoc([rich]);
    expect(doc).toContain("`repo` (string, required): org/repo");
    expect(doc).toContain("one of `day`, `week`");
    expect(doc).toContain("default `week`");
    expect(doc).toContain("`limit` (number, optional)");
  });

  test("says None for a tool with no inputs and marks missing metadata", () => {
    const doc = renderMcpToolsDoc([noopTool]);
    expect(doc).toContain("**Inputs:** None");
    expect(doc).toContain("**Row fields:** Not documented");
  });

  test("sorts by name regardless of input order", () => {
    const doc = renderMcpToolsDoc([rich, echoTool]);
    expect(doc.indexOf("fixture_echo")).toBeLessThan(
      doc.indexOf("tasks_summary"),
    );
  });

  test("handles an empty tool list", () => {
    expect(renderMcpToolsDoc([])).toContain("_No tools available._");
  });
});

describe("docs/mcp-tools.md", () => {
  test("is current with the registry and lists every registry tool and no other", () => {
    const file = readFileSync(
      join(import.meta.dir, "..", "docs", "mcp-tools.md"),
      "utf8",
    );
    expect(file).toBe(renderMcpToolsDoc(registry));
    const headings = [...file.matchAll(/^## `(.+)`$/gm)].map((m) => m[1]);
    expect(headings.sort()).toEqual(registry.map((t) => t.name).sort());
  });
});
