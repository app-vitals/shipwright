# Plan: env-leak-patrol

Requested by Dan McAulay (Slack). Agents run Claude Code with every configured env var in scope, so the model can read a secret and it ends up in the session transcript (and on the wire). This session adds a detective control: scan Claude Code transcripts for the exact values of the agent's own secret env vars, record leaks per variable, and make rotation fast.

## Pass 1 — specs: none (verbal description)

### Design

**Scanner core** (`plugins/shipwright/scripts/leak-scan/`): pure function, no Shipwright imports (kept extractable; open-sourcing is deferred until it exists and there is pull). Input: transcript paths + `name -> value` map. Matches the raw value plus base64 and URL-encoded forms. Output: findings of `{envVar, sessionId, file, line, timestamp}`. Findings never contain the value. Detection is exact-match only in v1 (decision: no gitleaks sweep yet; keeps the core dependency-free).

**Patrol**: runs on the agent itself, because the real env values and `~/.claude/projects` transcripts live there. Builds the secret map from `process.env`, limited to keys that `GET /agents/{id}/envs` flags as secret (`secretKeys`), skipping short or low-entropy values. Scans only transcript lines newer than the last run. For each leaked var, files one HITL task. New per-agent patrol, not an extension of `security-scan` (which is per-repo and reads repo contents).

**Ledger = task metadata (decision).** No `PatrolFinding` rows and no new table. Each HITL task carries `metadata.leakPatrol = { agentId, envVar, firstSeen, sessions[] }`; dedup works like error patrol's `metadata.errorPatrol`: skip a var that already has an active task. One task is one leak-and-rotate cycle; leak frequency per var is the count of tasks sharing `envVar`. Tasks need a `repo`, so they file against `app-vitals/shipwright`.

**Rotation**: `rotate-leaked-key <task-id>` reads `agentId`/`envVar` from the task, the admin key from the local env, and the new value from a no-echo prompt (never argv, shell history or a transcript). It calls `PATCH /agents/{id}/envs` (updates only the named key) and releases the task.

**Auto-rotation seam (future, not in this plan):** each known key type may later get an optional provider that mints a new key and revokes the old one without a console approval. When a provider exists the patrol rotates and resolves the finding itself and files no HITL task. Start with the manual flow and make sure it works.

**Positioning:** rotation only matters for keys that must be given to Claude Code. General advice is MCP, ideally a proxy MCP layer holding the real keys so the agent never has them.

### Breaking Change Safety
All tasks are additive (new scripts, skill, cron, docs). Safe to deploy standalone: yes.

### Tasks

| ID | Title | Layer | Deps | Complexity / Model |
|----|-------|-------|------|-----|
| env-leak-patrol-1.1 | feat: add leak-scan exact-match scanner core | Shared | — | 3 / sonnet |
| env-leak-patrol-1.2 | feat: add leak-scan patrol skill and HITL task filing | Background | 1.1 | 4 / sonnet |
| env-leak-patrol-1.3 | feat: seed the leak-scan system cron for coding agents | Background | 1.2 | 3 / sonnet |
| env-leak-patrol-2.1 | feat: add rotate-leaked-key local script | CLI | 1.2 | 3 / sonnet |
| env-leak-patrol-3.1 | docs: leak patrol and MCP-proxy guidance | Shared | 1.3, 2.1 | 1 / haiku |

### Dependency Map

```
[START]
  └─ 1.1 scanner core
        └─ 1.2 patrol skill + task filing
              ├─ 1.3 system cron seed ─┐
              └─ 2.1 rotate script ────┴─ 3.1 docs
```

HITL scan: no tasks require human steps.
