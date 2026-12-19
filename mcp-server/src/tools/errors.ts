/**
 * tools/errors.ts
 * Error for a tool call the caller can fix (bad or unsupported input). The
 * message is written for the MCP caller and is surfaced as-is.
 */

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}
