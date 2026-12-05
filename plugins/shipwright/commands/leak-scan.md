---
name: leak-scan
description: "Scan this agent's Claude Code transcripts for the exact values of its own secret env vars and file one HITL rotation task per leaked variable. Records the run in the task store; never prints a secret value. Flags: --cron ID, --dry-run (scan and report, file and record nothing)."
---

# /leak-scan

Build the secret map from this agent's `process.env` (limited to the `secretKeys` reported by
`GET /agents/{id}/envs`), scan `~/.claude/projects` transcripts since the last run, and file
one HITL task per leaked env var, deduped against active leak tasks. Runs on the agent itself.

**Flags:**
- `--cron ID` — system-cron id (falls back to `leak-patrol`; that cron is seeded in a follow-up task)
- `--dry-run` — scan and print what would be filed, but file and record nothing

Invoke the leak-scan skill.
