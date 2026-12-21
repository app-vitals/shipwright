```bash
codex mcp add <name> -- <command> [args...]
# or, for an HTTP server:
codex mcp add <name> --url <url>
```

This writes the registration into `~/.codex/config.toml`. On a Shipwright agent, `~/.codex` lives on the
agent's persistent volume, which survives pod restarts; the container's own filesystem does not. If an MCP
server you registered "disappeared," check that `~/.codex/config.toml` is on the persistent volume and still
contains your registration.
