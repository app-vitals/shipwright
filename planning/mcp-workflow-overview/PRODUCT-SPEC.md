# Workflow overview for assistants

**Date:** 2027-01-02 · **Session:** mcp-workflow-overview · **Repos:** app-vitals/shipwright

## Goal
An assistant that connects to Shipwright, through the MCP server or the plugin, knows up front how Shipwright works: new work goes through plan-session before any task exists.

## Problem
- The MCP server sets no `instructions` field, and no chat tool description says how new work starts.
- The plugin loads only skill names and descriptions. Nothing loads an overview.
- The plugin README describes an old flow.

## Scope
- One short shared overview, structured as the Shipwright loop and agent operations.
- The plugin loads it with a SessionStart hook in every session.
- The MCP server sends it as `instructions`. The text is shared across permission levels; each connection names only the tools it has.
- The MCP text does not present plugin skills as runnable, and the plugin text names no MCP tool.
- Skill description, guide and README fixes so they agree with it.

Not in scope: blocking direct task creation in the task store.

## Success Criteria
- A new session with the plugin, and a new MCP connection, both receive the overview.
- The overview is under 2,048 characters and every tool and skill it names exists.
- No plugin skill description or guide invites filing build tasks directly.
