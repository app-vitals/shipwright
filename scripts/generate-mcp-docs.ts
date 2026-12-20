/**
 * scripts/generate-mcp-docs.ts
 * Generate the MCP tool reference from the hand-written tool registry.
 *
 * Reads `registry` from `mcp-server/src/tools/registry.ts` and renders one
 * Markdown section per tool: name, description, inputs, returned row fields
 * and an example question. Output is sorted by name and only written when the
 * content changed, so a clean checkout produces no diff.
 *
 * Output: `docs/mcp-tools.md`. Regenerate with:
 *   bun run generate:mcp-docs
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
function renderInputs(tool: ToolModule): string {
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
export function renderMcpToolsDoc(tools: readonly ToolModule[]): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));

  const header = `<!-- GENERATED FILE — do not edit by hand. -->
<!-- Produced by scripts/generate-mcp-docs.ts from mcp-server/src/tools/registry.ts. -->
<!-- Regenerate with: bun run generate:mcp-docs -->

# MCP Server Tool Reference

Read-only tools served by \`@shipwright/mcp-server\`, taken from the tool registry
(\`mcp-server/src/tools/registry.ts\`). See [architecture.md](./architecture.md#mcp-server)
for how the server is wired.

## Questions you can ask

Each question maps to the tools that answer it. Every tool is read-only.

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

## Adding the connector

1. Deploy the server with OAuth on: \`mcpServer.enabled=true\`, \`mcpServer.oauth.enabled=true\`,
   \`mcpServer.publicUrl\` and the signing-key Secret (see
   [deploy-kubernetes-networking.md](./deploy-kubernetes-networking.md#mcp-server-opt-in)).
2. In Claude, add a custom connector and paste \`<publicUrl>/mcp\`. Sign in with an email on
   \`SHIPWRIGHT_ADMIN_ALLOWED_EMAILS\`.
3. Ask the questions above.

The edge must pass these paths to the server without authentication of its own and without
stripping the prefix (the server does its own bearer and OAuth checks):

- \`/mcp\`
- \`/mcp/oauth/*\`
- \`/.well-known/oauth-authorization-server\`
- \`/.well-known/oauth-protected-resource\` (and its \`/mcp\` suffixed form)

`;

  if (sorted.length === 0) return `${header}_No tools available._\n`;

  const sections = sorted.map((tool) => {
    const rowFields = tool.rowFields?.length
      ? tool.rowFields.map((f) => `\`${f}\``).join(", ")
      : "Not documented";
    return `## \`${tool.name}\`

${tool.description}

- **Inputs:** ${renderInputs(tool)}
- **Row fields:** ${rowFields}
- **Example question:** ${tool.exampleQuestion ?? "Not documented"}
`;
  });

  return `${header}${sections.join("\n")}`;
}

/** Write the doc only when its content changed. Returns whether it wrote. */
function generateMcpDocs(): boolean {
  const next = renderMcpToolsDoc(registry);
  if (existsSync(outPath) && readFileSync(outPath, "utf8") === next)
    return false;
  writeFileSync(outPath, next);
  return true;
}

if (import.meta.main) {
  const wrote = generateMcpDocs();
  console.log(
    `${wrote ? "Wrote" : "Unchanged:"} ${registry.length} MCP tools ${outPath}`,
  );
}
