---
name: leak-scan
description: Scan this agent's Claude Code transcripts for the exact values of its own secret env vars and file one HITL rotation task per leaked variable. Per-agent patrol; no repo files, no code changes, never prints a secret value.
---

# Leak Scan

Agents run Claude Code with every configured env var in scope, so a secret can end up in a
session transcript. This patrol runs **on the agent itself** (the real values and
`~/.claude/projects` live there), finds transcript lines containing the exact value of one of the
agent's secret env vars (raw, base64 or URL-encoded), and files **one HITL task per leaked env
var** so a human rotates the key. It is a per-agent patrol, not a per-repo scan, and makes no code
changes.

The logic lives in `scripts/leak-scan/patrol.ts` (scanner core: `scripts/leak-scan/scanner.ts`).
The ledger is task metadata: each task carries `metadata.leakPatrol = { agentId, envVar,
firstSeen, sessions[] }`. There are no PatrolFinding rows.

---

## Setup: Parse Arguments

- `--cron ID` — the system-cron id (falls back to `leak-patrol`; that cron is seeded in a follow-up task); used as `CRON_ID`.
- `--dry-run` — scan and print what would be filed; file and record nothing.

`REPO` is always `app-vitals/shipwright` (tasks need a repo; the leak itself is per-agent).

## Step 0: Preconditions

Confirm these are set (check presence only, e.g. `[ -n "$VAR" ] && echo yes`): `SHIPWRIGHT_API_URL`,
`SHIPWRIGHT_AGENT_ID`, `SHIPWRIGHT_AGENT_API_KEY`, `SHIPWRIGHT_TASK_STORE_URL`,
`SHIPWRIGHT_TASK_STORE_TOKEN`. If any is missing, print which one (by name) and stop; record
nothing.

**Never echo, print, log or write any env var value, and never `env`/`printenv`/`set` the
environment.** Reference variables by name only.

## Step 1: Load Prior State

Read-only (also runs in `--dry-run`):

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts" prior --cron "$CRON_ID" --repo "$REPO"
```

Take `SINCE` = `latest.machineState.scannedUntil` (empty on the first run, which scans every
transcript).

## Step 2: Scan and File

```bash
TMP="$(mktemp -d)"
bun "${CLAUDE_PLUGIN_ROOT}/scripts/leak-scan/patrol.ts" --cron "$CRON_ID" --repo "$REPO" \
  ${SINCE:+--since "$SINCE"} --result "$TMP/result.json" ${DRY_RUN:+--dry-run}
```

The script:

1. Calls `GET $SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/envs` (bearer
   `$SHIPWRIGHT_AGENT_API_KEY`) and reads `secretKeys`. The response is masked; values come from
   `process.env`, and short or low-entropy values are skipped.
2. Scans transcripts for lines newer than `SINCE` (`scanTranscripts`).
3. Groups findings per env var (earliest `firstSeen`, unique `sessions`).
4. Dedups against active leak tasks (see below).
5. Files the survivors with `POST /tasks/bulk`, and refuses to post if a payload contains any
   secret value.

### Dedup

Active tasks are read with `GET /tasks?status={pending|in_progress|blocked}&repo=...&source=leak-scan&limit=1000`,
following `nextCursor`. An env var is **skipped** when an active task has the same
`metadata.leakPatrol.agentId` and `envVar` (`Skipping {ENV_VAR} — leak task already active`). A
var whose task is `closed`, `done` or `cancelled` files a **new** task on a new leak: one task is
one leak-and-rotate cycle.

### Task shape

`id` `leak-{agent}-{env-var}-{timestamp}`, `source: "leak-scan"`, `originKind: "cron"`,
`originRef: CRON_ID`, `repo: app-vitals/shipwright`, `kind: dev`, `status: pending`,
**`hitl: true`**, and `metadata.leakPatrol`. The description names the env var and sessions (never
the value) and has a **Human steps** section pointing at `rotate-leaked-key <task-id>`, which
reads the agent and env var from the task, prompts for the new value without echo, updates only
that key and releases the task. Humans run it through `/shipwright:hitl`.

## Step 3: Record the Run

Skip on `--dry-run`:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/cron-run-recorder.ts" record --cron "$CRON_ID" --repo "$REPO" \
  --commit "$(git -C "${CLAUDE_PLUGIN_ROOT}" rev-parse HEAD)" --result "$TMP/result.json"
rm -rf "$TMP"
```

`result.json` holds `{outcome, metrics, machineState: {scannedUntil}}` (`outcome` is `no_op`
when nothing leaked). A failed scan exits non-zero and records nothing, so the next run re-scans
the same window.

## Step 4: Print Summary

Cap the final response at 3-5 lines:

```
LEAK SCAN COMPLETE — agent {id}: {N} leaked var(s), {F} filed, {S} skipped (already active)
{If filed: "HITL tasks: {ids}. Rotate with: rotate-leaked-key <task-id>"}  {If zero: "No leaks found."}
{If --dry-run: "Dry run — nothing filed or recorded."}
```

---

## Constraints (Do Not Violate)

- **Never print, log, persist or post a secret value** — not in task text, summaries, errors or
  temp files. Findings contain only env var names, session ids, files, lines and timestamps.
- **One HITL task per leaked var**, `hitl: true`; never auto-rotate here.
- **Skip vars with an active leak task.**
- **Use the Shipwright API** (`SHIPWRIGHT_API_URL` + agent key) for `secretKeys`, not any other
  admin surface.
- **No code changes, no repo writes, no git operations** beyond reading `HEAD`.
- **`--dry-run` files and records nothing.**
