/**
 * Unit tests for the pure rendering in generate-mcp-docs.ts, plus a check that
 * the checked-in docs/mcp-tools.md matches the registry.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatRegistry } from "../mcp-server/src/tools/chat/chat-registry.ts";
import { chatSend, chatWait } from "../mcp-server/src/tools/chat/chat-tools.ts";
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

  test("renders chat tools after the read tools, with their hints", () => {
    const doc = renderMcpToolsDoc([rich], [chatWait, chatSend]);
    expect(doc.indexOf("tasks_summary")).toBeLessThan(
      doc.indexOf("# Chat tools"),
    );
    expect(doc.indexOf("## `chat_send`")).toBeLessThan(
      doc.indexOf("## `chat_wait`"),
    );
    expect(doc).toContain(
      "- **Hints:** write (destructive: no, idempotent: yes)",
    );
    expect(doc).toContain("- **Hints:** read-only");
    expect(doc).toContain("`clientRequestId` (string, required)");
    expect(doc).toContain(
      "Ask the coding agent whether the release is blocked.",
    );
  });
});

describe("docs/mcp-tools.md", () => {
  const doc = renderMcpToolsDoc(registry, chatRegistry);

  test("never says every tool is read-only", () => {
    const flat = doc.replace(/\s+/g, " ");
    expect(flat).not.toMatch(/\b(all|every)( MCP)? tools?\b[^.]*read-only/i);
    // The old opening line, which described the whole server as read-only.
    expect(flat).not.toContain("Read-only tools served by");
  });

  test("lists read and chat tools separately and names the chat tools that write", () => {
    const readAt = doc.indexOf("\n# Read tools\n");
    const chatAt = doc.indexOf("\n# Chat tools\n");
    expect(readAt).toBeGreaterThan(0);
    expect(chatAt).toBeGreaterThan(readAt);
    for (const tool of registry) {
      const at = doc.indexOf(`## \`${tool.name}\``);
      expect(at > readAt && at < chatAt).toBe(true);
    }
    for (const tool of chatRegistry)
      expect(doc.indexOf(`## \`${tool.name}\``)).toBeGreaterThan(chatAt);

    const names = (writes: boolean) =>
      chatRegistry
        .filter((t) => !t.readOnlyHint === writes)
        .map((t) => `\`${t.name}\``)
        .sort()
        .join(", ");
    expect(doc).toContain(`Chat tools that write: ${names(true)}.`);
    expect(doc).toContain(`Chat tools that only read: ${names(false)}.`);
  });

  test("is current with the registries and lists every read and chat tool and no other", () => {
    const file = readFileSync(
      join(import.meta.dir, "..", "docs", "mcp-tools.md"),
      "utf8",
    );
    expect(file).toBe(renderMcpToolsDoc(registry, chatRegistry));
    const headings = [...file.matchAll(/^## `(.+)`$/gm)].map((m) => m[1]);
    expect(headings.sort()).toEqual(
      [...registry, ...chatRegistry].map((t) => t.name).sort(),
    );
  });
});
