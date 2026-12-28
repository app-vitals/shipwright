# Plan: patrol-self-cleanup

**Date**: 2026-12-28
**Repos**: app-vitals/shipwright

## Problem

A failed scan task stays `blocked`, and the scheduler skips that repo while any scan task for it is open, so a patrol can stop for weeks until someone closes it. Nothing closes a patrol's task once the problem is gone. Removing holds without a limit would let the queue grow without bound, which is discouraging to work through.

## Goal

The system knows when to scan, fix and queue. Users have no unblock step, and the queue stays bounded.

## Design

- **Cap**: each system cron has a max-open-tasks setting (default 3) per repo, editable on the settings page. Every unfinished task the patrol filed for that repo counts, including ones waiting on a person. Scans always run. Findings over the cap are not filed; a later run files them, most severe first, as slots free up. Critical and high security findings skip the cap.
- **No holds**: a `blocked` scan task no longer stops the next run. At most one blocked scan task per cron and repo is kept as the notice: a later success closes it, a later failure replaces it. `pending` and `in_progress` scan tasks still dedupe.
- **Self-close**: when a successful scan no longer reports a finding, its unstarted task (pending and unclaimed, or blocked for review, with no PR) is cancelled with a reason. Started work is never touched, and a skipped or partial scan closes nothing.
- **Visibility**: the settings page shows which cron and repo is failing, why and since when. The agent captures a Sentry exception when a system-cron task ends blocked, fingerprinted per cron and repo, so error patrol files one task for it like any other error. Without Sentry configured, the settings page still shows it.

## Decisions

- Cap per patrol per repo, not one cap across patrols. Default 3.
- One self-closing failure notice per cron and repo.
- Sentry capture comes from the agent, not the task store.
- Error patrol files tasks for patrol failures; they are not filtered out.

## Tasks

| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| patrol-self-cleanup-1.1 | none | 1.2 | |
| patrol-self-cleanup-1.2 | 1.1 | 2.1 | |
| patrol-self-cleanup-2.1 | 1.2 | none | |
| patrol-self-cleanup-3.1 | none | none | |
| patrol-self-cleanup-4.1 | none | none | |

```
[START]
  ├─ 1.1: cap setting
  │     └─ 1.2: apply the cap
  │           └─ 2.1: failed scans no longer hold a repo
  ├─ 3.1: self-close
  └─ 4.1: show failures
```

The cap ships before holds are removed, so patrols that resume cannot flood the queue.

## Breaking change safety

- The new column is additive with a default. The default cap changes behaviour for existing installs: patrols file fewer tasks at once. Safe to deploy standalone: yes.
- 2.1 changes scheduler behaviour: previously held repos resume on their next run.

HITL scan: no tasks require human steps.
