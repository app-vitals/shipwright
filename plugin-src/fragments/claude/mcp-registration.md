```bash
claude mcp add <name> <command> [args...]
# or, for an HTTP/SSE server:
claude mcp add --transport http <name> <url>
```

This writes the registration into `~/{% include config-root %}.json`. On a Shipwright agent, `~/{% include config-root %}.json`
is **not** a real file — it's a symlink to `$AGENT_HOME/claude.json`, set up by
`ensureDotClaudeSymlink()` in `agent/src/setup.ts` at every startup. The same function also
symlinks `~/{% include config-root %}` → `$AGENT_HOME/dot-claude`. Both live on the agent's persistent volume
(PVC), which survives pod restarts; the container's own filesystem does not.

This matters because `~/{% include config-root %}.json` is where MCP server registrations actually live —
**outside** `~/{% include config-root %}/`, as a sibling file — so it needs its own symlink distinct from the
`~/{% include config-root %}` directory symlink. Without it, a server you register with `claude mcp add` would
be written into the ephemeral image copy of `~/{% include config-root %}.json` and silently vanish the next time
the pod restarts, because {% product %} would read the fresh image copy instead of the PVC's
persisted one. If an MCP server you registered "disappeared," this symlink is the first thing
to check — confirm `~/{% include config-root %}.json` is actually a symlink (`ls -la ~/{% include config-root %}.json`) pointing at
`$AGENT_HOME/claude.json`, and that the target file exists and contains your registration.