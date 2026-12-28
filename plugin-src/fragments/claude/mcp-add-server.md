On a managed agent, register MCP servers in the admin app, not with a CLI command. The agent's
MCP proxy is the only MCP server {% product %} sees, and at startup it removes every other
entry from the config, so a server added from the command line does not survive.

1. Open the agent in the admin app and go to the **Integrations** section's **MCP Servers** card.
2. Add the server: a `stdio` server needs a command and args, an `http` server needs an
   https URL. For an OAuth-protected server, use **Add by URL** and click **Connect**.
3. Set the **tool allowlist**: the proxy exposes only the tools you list, so an empty
   allowlist exposes nothing.
4. Put secrets in the card's **credentials** field (write-only, encrypted, shown as `***`),
   never in the command line, so they don't show up in process listings.

Full reference: [`mcp-proxy.md`](../../../docs/platform/mcp-proxy.md) and
[`mcp-connectors.md`](../../../docs/platform/mcp-connectors.md).