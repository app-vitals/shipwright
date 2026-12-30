/**
 * What kind of transcript line a match was on, without copying any of its text:
 * the line type and where the value came from.
 */

/** tool_use id -> tool name, gathered from earlier lines of one transcript. */
export type ToolNames = Map<string, string>;

export type Source =
  | "command output"
  | "file read"
  | "tool output"
  | "command"
  | "tool input"
  | "message"
  | "request log"
  | "other"
  | "unknown";

type Block = {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  tool_use_id?: unknown;
};

function contentOf(obj: unknown): unknown {
  return (obj as { message?: { content?: unknown } } | null)?.message?.content;
}

function blocksOf(obj: unknown): Block[] {
  const content = contentOf(obj);
  return Array.isArray(content)
    ? content.filter((b): b is Block => !!b && typeof b === "object")
    : [];
}

export function collectToolNames(obj: unknown, names: ToolNames): void {
  for (const b of blocksOf(obj))
    if (
      b.type === "tool_use" &&
      typeof b.id === "string" &&
      typeof b.name === "string"
    )
      names.set(b.id, b.name);
}

/** `holds` says whether a content block contains the matched value. */
export function lineSource(
  obj: unknown,
  holds: (block: unknown) => boolean,
  names: ToolNames,
): Source {
  if (!obj || typeof obj !== "object") return "unknown";
  const type = (obj as { type?: unknown }).type;
  if (type === "api-request") return "request log";
  const blocks = blocksOf(obj);
  // A value outside every block is a copy of the tool result held elsewhere.
  const block =
    blocks.find((b) => holds(b)) ??
    blocks.find((b) => b.type === "tool_result" || b.type === "tool_use");
  if (block?.type === "tool_result") {
    const name = names.get(String(block.tool_use_id));
    if (name === "Bash") return "command output";
    return name === "Read" ? "file read" : "tool output";
  }
  if (block?.type === "tool_use")
    return block.name === "Bash" ? "command" : "tool input";
  return block || typeof contentOf(obj) === "string" ? "message" : "other";
}
