/**
 * scripts/generate-mcp-docs.ts
 * Generate the MCP tool reference from the hand-written tool registry.
 *
 * Reads `registry` from `mcp-server/src/tools/registry.ts` and the chat tools
 * from `mcp-server/src/tools/chat/chat-registry.ts`, and renders one Markdown
 * section per tool: name, description, inputs, returned row fields and an
 * example question. Read tools and chat tools are listed under separate
 * headings; chat tools state their read/write hints and the ones that write
 * are named. Each list
 * is sorted by name and the file is only written when the content changed, so
 * a clean checkout produces no diff.
 *
 * Output: `docs/mcp-tools.md`. Regenerate with:
 *   bun run generate:mcp-docs
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chatRegistry } from "../mcp-server/src/tools/chat/chat-registry.ts";
import type { ChatToolModule } from "../mcp-server/src/tools/chat/chat-tool-module.ts";
import {
  inputJsonSchema,
  registry,
  type ToolModule,
} from "../mcp-server/src/tools/registry.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outPath = join(__dirname, "..", "docs", "mcp-tools.md");

interface JsonSchemaProp {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
}

/** Render a tool's inputs as a Markdown list, or "None". */
function renderInputs(tool: ToolModule | ChatToolModule): string {
  const schema = inputJsonSchema(tool) as {
    properties?: Record<string, JsonSchemaProp>;
    required?: string[];
  };
  const entries = Object.entries(schema.properties ?? {});
  if (entries.length === 0) return "None";
  const required = new Set(schema.required ?? []);
  return entries
    .map(([name, prop]) => {
      const type = Array.isArray(prop.type)
        ? prop.type.join(" | ")
        : (prop.type ?? "any");
      const opts = [
        type,
        required.has(name) ? "required" : "optional",
        prop.enum
          ? `one of ${prop.enum.map((v) => `\`${v}\``).join(", ")}`
          : "",
        prop.default !== undefined ? `default \`${prop.default}\`` : "",
      ].filter(Boolean);
      const desc = prop.description ? `: ${prop.description}` : "";
      return `  - \`${name}\` (${opts.join(", ")})${desc}`;
    })
    .join("\n")
    .replace(/^/, "\n");
}

/**
 * Render the full MCP tools reference as Markdown. Pure: no file I/O.
 * Tools are sorted by name so regeneration is diff-stable.
 */
export function renderMcpToolsDoc(
  tools: readonly ToolModule[],
  chatTools: readonly ChatToolModule[] = [],
): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const sortedChat = [...chatTools].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  const header = `<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/tools/registry.ts. -->
<!-- Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

Tools served by \`@shipwright/mcp-server\`, in two separate lists: the read tools
(\`mcp-server/src/tools/registry.ts\`), none of which can write, and the chat tools
(\`mcp-server/src/tools/chat/chat-registry.ts\`), some of which write. See
[architecture.md](./architecture.md#mcp-server) for how the server is wired.

## Questions you can ask

Each question maps to the tools that answer it. Rows 1 to 8 use read-only tools; row 9 uses the
chat tools, which are listed only when chat is configured and the connection holds the chat grant,
and act for the signed-in person.

| # | Question | Tools |
|---|----------|-------|
| 1 | What is the status of my sessions (all, or only mine)? | \`sessions_list\`, \`whoami\` |
| 2 | What is the status of the tasks in a session? Is it blocked, on what and why? | \`session_get\`, \`tasks_list\`, \`task_get\`, \`blocked_overview\` |
| 3 | The same, for one account or one repo | \`sessions_list\`, \`tasks_list\`, \`blocked_overview\` (with the account or repo filter), \`accounts_list\` |
| 4 | What is any recorded metric for a period? | \`metrics_catalog\`, \`metric_get\` |
| 5 | Did dev-task, patch or review adherence go up or down in the last week? | \`adherence_trend\` |
| 6 | If it went down, why (steps, repos, agents, versions, reasons)? | \`adherence_explain\`, \`adherence_skipped\`, \`adherence_run\` |
| 7 | What is the Perfect PR rate, its trend, and which PRs missed and where? | \`perfect_pr\`, \`prs_list\`, \`pr_get\` |
| 8 | Review findings by severity and category over time | \`review_findings\` |
| 9 | Ask an agent something, read its reply, or pick up an earlier conversation | \`chat_agents_list\`, \`chat_send\`, \`chat_wait\`, \`chat_threads_list\`, \`chat_thread_get\` |

## Adding the connector

1. Deploy the server with OAuth on: \`mcpServer.enabled=true\`, \`mcpServer.oauth.enabled=true\`,
   \`mcpServer.publicUrl\` and the signing-key Secret (see
   [deploy-kubernetes-networking.md](./deploy-kubernetes-networking.md#mcp-server-opt-in)).
2. In Claude, add a custom connector and paste \`<publicUrl>/mcp\`. Sign in with an email on
   \`SHIPWRIGHT_ADMIN_ALLOWED_EMAILS\`. With \`SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN\` on, account
   owners and members can also sign in; they get the chat tools only.
3. Ask the questions above.

The edge must pass these paths to the server without authentication of its own and without
stripping the prefix (the server does its own bearer and OAuth checks):

- \`/mcp\`
- \`/mcp/oauth/*\`
- \`/.well-known/oauth-authorization-server\`
- \`/.well-known/oauth-protected-resource\` (and its \`/mcp\` suffixed form)

`;

  if (sorted.length === 0 && sortedChat.length === 0)
    return `${header}_No tools available._\n`;

  const section = (tool: ToolModule | ChatToolModule, hints?: string) => {
    const rowFields = tool.rowFields?.length
      ? tool.rowFields.map((f) => `\`${f}\``).join(", ")
      : "Not documented";
    return `## \`${tool.name}\`

${tool.description}

${hints ? `- **Hints:** ${hints}\n` : ""}- **Inputs:** ${renderInputs(tool)}
- **Row fields:** ${rowFields}
- **Example question:** ${tool.exampleQuestion ?? "Not documented"}
`;
  };

  const sections = sorted.map((tool) => section(tool));
  if (sorted.length > 0) sections.unshift("# Read tools\n");
  if (sortedChat.length === 0) return `${header}${sections.join("\n")}`;

  const names = (writes: boolean) =>
    sortedChat
      .filter((tool) => !tool.readOnlyHint === writes)
      .map((tool) => `\`${tool.name}\``)
      .join(", ") || "none";

  const chatIntro = `# Chat tools

Chat tools that write: ${names(true)}.
Chat tools that only read: ${names(false)}.

Served only when chat is configured (\`SHIPWRIGHT_MCP_SERVER_ADMIN_URL\` and
\`SHIPWRIGHT_MCP_SERVER_CHAT_KEY\`; with the Helm chart,
[\`mcpServer.chat.enabled\`](./deploy-kubernetes-networking.md#mcp-chat-tools-opt-in)) and only to a signed-in person whose connection holds the
chat grant: the service token, the stdio transport and a token without the grant are refused and
list no chat tools. The grant is issued at sign-in only when the consent page said the connection
can send messages to agents as the person and they allowed it, and only to a client whose redirect
address is chat-approved (Claude's hosted callback, loopback, or
\`SHIPWRIGHT_MCP_SERVER_CHAT_REDIRECT_URIS\`). Connections made before the grant existed have none:
reconnect once to gain it. With \`SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN\` on, account owners and
members can sign in too, from a chat-approved client only: they are listed and can call only the
chat tools, the read tools are hidden and refused, and \`whoami\` reports them as not an admin.
They call the admin chat API as that person; access, state, search
and ordering all come from it. Waits are capped by
\`SHIPWRIGHT_MCP_SERVER_CHAT_MAX_WAIT_SECONDS\` (default 45). A file sent with \`chat_send\` is
capped by \`SHIPWRIGHT_MCP_SERVER_CHAT_MAX_FILE_BYTES\` (default 1048576 bytes).

`;
  const chatSections = sortedChat.map((tool) =>
    section(
      tool,
      tool.readOnlyHint
        ? "read-only"
        : `write (destructive: ${tool.destructiveHint ? "yes" : "no"}, idempotent: ${tool.idempotentHint ? "yes" : "no"})`,
    ),
  );
  return `${header}${[...sections, chatIntro + chatSections.join("\n")].join("\n")}`;
}

/** Write the doc only when its content changed. Returns whether it wrote. */
function generateMcpDocs(): boolean {
  const next = renderMcpToolsDoc(registry, chatRegistry);
  if (existsSync(outPath) && readFileSync(outPath, "utf8") === next)
    return false;
  writeFileSync(outPath, next);
  return true;
}

if (import.meta.main) {
  const wrote = generateMcpDocs();
  console.log(
    `${wrote ? "Wrote" : "Unchanged:"} ${registry.length + chatRegistry.length} MCP tools ${outPath}`,
  );
}
