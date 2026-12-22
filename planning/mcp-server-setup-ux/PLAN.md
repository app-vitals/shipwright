# Plan: mcp-server-setup-ux

Home repo: app-vitals/shipwright. Target repos: app-vitals/agent (admin UI, MCP proxy, platform docs) and app-vitals/shipwright (plugin user guide and docs-site agent page).

## Pass 1 — 2026-12-22 — no spec file (scope agreed in chat)

### Background

Adding a hosted MCP server (a project-tracker server) to a managed agent exposed four gaps in the MCP Servers card and proxy:

1. The add forms render as one undifferentiated block with different buttons; it is hard to tell which form fits which server.
2. The form text and table say "blank = all tools", but the proxy exposes only allowlisted tools (`BackendConfig.allowedTools`: "Empty = none"; `toBackendConfigs` passes `toolAllowlist` straight through). A connected server with a blank allowlist exposes zero tools and nothing says why.
3. When a backend fails to connect, or exposes zero tools, the proxy child logs through its own console. Those lines never reach the supervisor log or error reporting, so a rejected credential left no trace.
4. Docs lag: the plugin user guide and the docs-site agent page (`site/src/content/docs/the-agent.mdx`, "Adding an MCP server" and its troubleshooting section) still say to register servers with `claude mcp add`, which the proxy removes at startup; the connectors guide does not say that some providers need a manual OAuth client or that a header token works.

Verified facts: the example provider accepts `Authorization: Bearer <api key>` over HTTP but rejects the bare key; it supports neither client ID metadata documents nor dynamic client registration; its tool names are PascalCase and are only discoverable through `tools/list`.

### Technical design

- **Blank allowlist (decision: keep the proxy fail-closed).** The allowlist stays authoritative; a blank one exposes nothing. The admin card shows blank as inert ("inert: no tools exposed") for http and stdio servers too, as it already does for the built-in entry, and the placeholder text no longer says "all tools". No proxy behavior change.
- **Failure visibility (decision: both).** Task 1.2 forwards the proxy's operational lines (`failed to connect`, `failed to list tools`, `exposes zero tools`, `returned 401; re-resolving`) through the supervisor's `console.log` with the existing `[mcp-proxy]` prefix, so error reporting receives them. Names only, never credentials or error text. Task 2.1 adds a proxy-to-admin report of per-server state (connected / failed / zero tools) plus discovered tool names, shown on the card.
- **Card UX (decision: sections plus a tool picker).** Task 2.2 splits the add forms into separate titled panels, each with one line on when to use it: connect with OAuth (URL probe), HTTP server with a token header, command (stdio), built-in Slack. The header box is labelled, with a hint for `Bearer `. Task 2.3 adds a "load tools" picker that fills the allowlist from the discovered tool names (depends on 2.1).
- **Docs.** Platform docs are authored in app-vitals/agent (task 3.1) and reach this repo through the conductor-owned snapshot, so no consumer task is planned. The plugin user guide fix is authored in `plugin-src/` and regenerated into `plugins/` (task 4.1). Task 4.1 also rewrites the MCP section of `site/src/content/docs/the-agent.mdx` ("Adding an MCP server", the "MCP server disappeared" troubleshooting and the security note) for the admin-card and proxy flow: servers are added on the agent's MCP Servers card, the proxy owns registration, and the allowlist must name the tools to expose. `site/docs-source-map.json` maps that page only to `docs/` files, so task 3.1 and docs refreshes will not reach it.

### Tasks

| Task | Repo | Title | Depends on | Model |
|---|---|---|---|---|
| mcp-server-setup-ux-1.1 | app-vitals/agent | fix: show blank MCP allowlist as inert | — | haiku |
| mcp-server-setup-ux-1.2 | app-vitals/agent | feat: forward MCP proxy operational logs via the supervisor | — | sonnet |
| mcp-server-setup-ux-2.1 | app-vitals/agent | feat: report MCP backend status and tool names to the admin card | 1.2 | opus |
| mcp-server-setup-ux-2.2 | app-vitals/agent | feat: separate titled sections for each MCP add form | 1.1 | sonnet |
| mcp-server-setup-ux-2.3 | app-vitals/agent | feat: load-tools picker for the MCP allowlist | 2.1, 2.2 | sonnet |
| mcp-server-setup-ux-3.1 | app-vitals/agent | docs: update MCP connector and proxy guides | 2.3 | sonnet |
| mcp-server-setup-ux-4.1 | app-vitals/shipwright | docs: replace claude mcp add in the user guide and the-agent.mdx | — | haiku |

### Dependency Map

```
[START]
  ├─ 1.1 inert blank allowlist ──── 2.2 sections ──┐
  ├─ 1.2 forward proxy logs ─────── 2.1 status ────┴─ 2.3 picker ── 3.1 docs
  └─ 4.1 user-guide + the-agent.mdx fix (shipwright, independent)
```

1.1 and 2.2 edit the same file, so 2.2 depends on 1.1 instead of sharing a branch. Priority is medium on every task.

### Breaking Change Safety

- 1.1, 2.2: UI-only; safe standalone.
- 1.2: log output only; safe standalone.
- 2.1 adds an admin endpoint and a proxy-to-admin report. Additive only; if the repo's breaking-change gate classifies it otherwise, the task must carry the pairing.
- 2.3 builds on 2.1; 3.1 and 4.1 are docs.

No flagged `@released` edges: the consumer work is docs only and arrives through the conductor.

### Not carried

Making blank mean "all tools" in the proxy was considered and rejected: write and delete tools would be exposed silently.
