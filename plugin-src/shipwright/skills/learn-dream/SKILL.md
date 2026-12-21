---
name: learn-dream
description: Extract cross-session learnings from past session transcripts in batch
argument-hint: "[--since <when>]"
---

# /learn-dream — Batch Learning from Session Transcripts

The interactive `learning-capture` skill needs a human in the loop — it reacts to a
correction as it happens. Autonomous agents (Managed Agents, background/cron agents) have
no human to react to. `/learn-dream` is how *they* learn: a batch job that reads past
session transcripts, finds patterns no single session could see, and routes the durable
ones to where they belong as task-store tasks.

This is the "dreaming" pattern — consolidation that happens *between* sessions, not
during them. It is agent-level, not per-repo: one run covers every repo the agent's
sessions touched. Run it manually, or wire it to a cron (see **Scheduling**).

## Usage

```
/learn-dream                      # transcripts from the last 14d (default)
/learn-dream --since 7d            # last 7 days
```

`--since` defaults to `14d`.

## Process

1. **Collect transcripts.** {% product %} stores session transcripts as JSONL under
   `~/{% include config-root %}/projects/<sanitized-project-path>/*.jsonl`. Managed Agents expose their own
   run logs. Gather every transcript in the `--since` window.

2. **Dispatch the `learning-dreamer` agent** (`agents/learning-dreamer.md`) with those
   transcripts. It mines cross-session patterns (recurring corrections, converged
   workflows, repeated failures, overridden `{% context_file %}` lines), applies the gate in
   `skills/learning-capture/references/generalization-gate.md` plus the recurrence and
   per-destination evidence bars, also prunes stale/duplicate/contradictory entries, and
   makes no edits itself. Its final answer is a JSON array of routed candidates. Candidates
   below their evidence bar are dropped by the agent; count them as dropped-for-evidence
   in the summary.

3. **Split off truly-local candidates.** Candidates whose destination is the agent's own
   workspace `{% context_file %}`, a local skill, or `{% include local-context-file %}` (non-null
   `local_justification`) are edited directly in the agent workspace. Local edits are
   confined to the agent workspace; nothing is ever applied to a repo checkout without a PR. Each local edit is listed in the summary.

4. **Build tasks.** Pipe the remaining candidates through the task builder:

   ```bash
   echo "$CANDIDATES" | bun plugins/shipwright/scripts/learn-dream-tasks.ts -
   ```

   It checks repo scope and active tasks and prints `{tasks, invalid, unroutable, deduped}`.
   Every emitted task already carries a valid repo, a branch and a stable id. Never
   hand-write or patch task objects; if the builder emits no task for a candidate, the
   candidate is not queued.

5. **Queue.** Bulk-POST only the `tasks` array the builder emitted:

   ```bash
   curl -sf -X POST \
     -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     -H "Content-Type: application/json" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks/bulk" \
     -d "$TASKS_FROM_BUILDER"
   ```

   Entries in `invalid` and `unroutable` are never queued or posted; `deduped` entries
   already have an active task. See `skills/task-store/SKILL.md` for the API.

6. **Print a summary:** tasks queued (count of `auto` and of `review`), `invalid` (with
   reasons), `unroutable` (each with its evidence, so a human can act on it), dropped for
   evidence, deduped, and the list of local edits made.

7. **No manual anchor.** The precheck (`scripts/check-learn-dream.ts`) derives its anchor
   from the end time (`completedAt`, falling back to `startedAt` only when absent) of this
   agent's last successful `learn-dream` cron run in the agent cron log, so nothing needs
   to be written here. Anchoring on the end time keeps this run's own session transcript
   from counting as new activity on the next firing. A run that fails partway through
   is not recorded as successful, so the anchor does not advance past unprocessed
   transcripts.

## Flushing the Harness TODO queue

The interactive track never crosses repos — when it spots a learning about a plugin or
skill, it logs a `# Harness TODO` in `{% include local-context-file %}`. This run drains that queue with
the same routing as above. This section overrides the older flush wording in
`agents/learning-dreamer.md` (direct edits, issues, one PR per repo, branchless hitl
tasks).

- Treat each entry as a candidate and route it by destination. Truly-local destinations
  follow step 3.
- Entries targeting an in-scope repo become tasks through `learn-dream-tasks.ts`, queued
  via `/tasks/bulk` like any other candidate.
- Entries for a repo outside the agent's scope come back as `unroutable`; report them in
  the summary with their evidence. No branchless hitl tasks are created and no task JSON
  is hand-written.
- Remove flushed entries (queued, deduped, or reported unroutable) from `# Harness TODO`.
  Entries that came back `invalid` stay in the queue.

## Scheduling

Wire it to run overnight so learnings are waiting in the morning:

```bash
# crontab — nightly at 3am
0 3 * * * cd /path/to/repo && {% include headless-cli %} "/learn-dream --since 14d"
```

Nothing lands unattended in a repo: every proposed change is a task that goes through the
normal PR and review flow.

## Why this is a separate track

Interactive capture and dreaming are two tracks of one loop, not competitors:

- **Interactive** — human present, reacts in real time, one good correction is enough.
- **Dreaming** — no human, runs in batch, needs recurrence to trust a pattern.

A team with both autonomous agents and humans at the keyboard runs both. A human
correcting {% include claude-name %} at 2pm and a dream job consolidating the fleet's transcripts at 3am
both end up as reviewed changes to the same context.
