/**
 * tools/tool-module.ts
 * Tool module types and `defineTool`, split from registry.ts so tool modules
 * can import them without a cycle through the registry.
 */

import type { z } from "zod";
import type {
  MetricsReader,
  TaskStoreReader,
} from "../upstream/upstream-reader.ts";

/**
 * Who is calling: a signed-in user (OAuth access token), or the service
 * token's identity (sees what an admin sees, has no email). A context with no
 * identity is treated as the service identity.
 */
export type Identity =
  | {
      kind: "user";
      userId?: string;
      email: string;
      admin?: boolean;
      /** Chat grant from the OAuth token; absent or false means no chat. */
      chat?: boolean;
    }
  | { kind: "service" };

/**
 * An account owner or member signed in over OAuth: a person who is not a
 * platform admin. They get the chat tools only; read tools are hidden and
 * refused (they read with the server's own credential, not per person).
 */
export function isMember(identity: Identity | undefined): boolean {
  return identity?.kind === "user" && identity.admin !== true;
}

/** What a handler may touch: GET-only readers, a clock and the caller. */
export interface ToolContext {
  taskStore: TaskStoreReader;
  metrics: MetricsReader;
  now: () => Date;
  identity?: Identity;
}

export interface ToolModule<S extends z.ZodObject = z.ZodObject> {
  name: string;
  /** Model-facing: say what the tool answers and when to use it. */
  description: string;
  inputSchema: S;
  readOnlyHint: true;
  /** Valid sample input, used by the read-only walk test. Defaults to `{}`. */
  exampleInput?: z.input<S>;
  /** Fields on each row the tool returns; listed in docs/mcp-tools.md. */
  rowFields?: readonly string[];
  /** One question a user might ask that this tool answers; used in the docs. */
  exampleQuestion?: string;
  handler: (args: z.output<S>, ctx: ToolContext) => Promise<unknown>;
}

/** Identity helper that keeps the schema type inferred for the handler. */
export function defineTool<S extends z.ZodObject>(
  tool: ToolModule<S>,
): ToolModule<S> {
  return tool;
}
