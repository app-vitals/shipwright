Register an MCP server the same way you would in any {% product %} session:

{% include mcp-registration %}

Do not point an MCP server registration at a secret directly in the command line if you can
avoid it — prefer an env var reference so the secret doesn't end up readable in `{% include mcp-list-cmd %}` output or process listings.