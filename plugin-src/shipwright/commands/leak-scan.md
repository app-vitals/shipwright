---
name: leak-scan
description: "Scan this agent's Claude Code transcripts for the exact values of its own secret env vars and file one HITL rotation task per leaked variable. Agent-scoped (repo-less tasks assigned to the agent); never prints a secret value. Flags: --cron ID, --dry-run (scan and report, file nothing)."
---

# /leak-scan

Build the secret map from this agent's `process.env` (limited to the `secretKeys` reported by
`GET /agents/{id}/envs`), scan `~/.claude/projects` transcripts since the last completed run of the leak-patrol cron, and file
one HITL task per leaked env var, deduped against active leak tasks. Runs on the agent itself.

**Flags:**
- `--cron ID` — cron id (falls back to `leak-patrol`, the coding-specialty agent cron)
- `--dry-run` — scan and print what would be filed, but file nothing

Invoke the leak-scan skill.
