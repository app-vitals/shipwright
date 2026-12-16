# Moving task data between accounts

The task store keeps every record in an account (`accountId`). When a
deployment is split into several accounts, the task data for some repos has to
follow its agents into the new account. `task-store/src/move-task-data.ts` is
the supported tool for that. It ships in the task-store image and runs against
the task-store database (`DATABASE_URL_SHIPWRIGHT_TASK_STORE`).

Agents, members and settings live in the admin database and are moved by the
platform's admin account move script, which ships in the admin image
(`@app-vitals/agent-admin`). The two databases are separate, so the two moves
are separate transactions. This page gives the order and the recovery steps.

## What moves

The mapping file lists repos and the account each one moves to. For every
listed repo the tool moves, from whatever account it is in now:

| Table | What moves |
|---|---|
| `Task` | tasks for the repo, plus every task in a moved session (also tasks with no repo) |
| `PullRequest` | PR records for the repo (their findings and events follow their PR) |
| `Session` | sessions whose tasks, home repo or documents belong to moved repos; a session moves whole |
| `PlanDocument` | every document of a moved session |
| `VerificationCheck` | checks for the repo |
| `CoverageSnapshot`, `ReadinessSnapshot` | snapshots for the repo |
| `RepoCronRun`, `PatrolFinding` | cron runs and patrol findings for the repo |
| `CiCheckResult` | CI workflow results for the repo |
| `ReviewerOutcome`, `ReviewFinding` | review-pass records for the repo (they carry their PR's repo, so they move with it) |
| `BlockEpisode` | block episodes for the repo (they carry the repo, so they move with it) |
| `SystemCronDefinition`, `SystemCronTrigger` | never moved (they belong to an account, not a repo); only the `repos` list of a selected-scope definition is edited, see below |

`TaskEvent`, `PrFinding` and `PullRequestEvent` have no `accountId`. They keep
pointing at their parent row and move with it.

The tool lists every table with an `accountId` column in the live database and
refuses to run if one is not in the list above. A schema change that adds an
account-scoped table must extend the tool first (`ACCOUNT_SCOPED_TABLES` in
`task-store/src/task-data-move.ts`; a unit test keeps that list equal to the
schema).

## Mapping file

Keep the real mapping outside the repo (it names your accounts and repos). The
repo ships only a made-up example, `task-store/task-data-move.example.json`:

```json
{
  "repos": [
    { "repo": "example-org/example-app", "toAccountId": "example-account-a" },
    { "repo": "another-org/another-app", "toAccountId": "example-account-b" }
  ]
}
```

Repos match case-insensitively. Each repo may appear once.

## Running it

Copy the mapping into the running task-store pod and run the tool there
(`<task-store>` is the task-store Deployment of your Helm release):

```bash
kubectl cp mapping.json <namespace>/<task-store-pod>:/tmp/mapping.json
kubectl exec -n <namespace> deploy/<task-store> -- \
  bun task-store/src/move-task-data.ts --mapping /tmp/mapping.json
```

| Command | Effect |
|---|---|
| `--mapping FILE` | Preview (the default). Prints per-table counts and writes nothing. |
| `--mapping FILE --apply --receipt OUT` | Moves everything in one serializable transaction and writes a receipt to `OUT` before it commits. `OUT` must not exist. |
| `--reverse RECEIPT` | Previews putting back what the receipt moved. |
| `--reverse RECEIPT --apply` | Puts it back in one transaction. |

Exit codes: `0` done, `1` refused (nothing written, every reason printed), `2`
usage or input error, `3` unexpected error (the transaction rolled back before
commit).

The receipt lists every moved row with the account it came from. Copy it out of
the pod straight away (`kubectl cp`) and keep it with the mapping: it is the
only exact record of what moved, and the pod's filesystem does not survive a
restart.

- **Safe to rerun.** Rows already in their target account are not selected, so
  a second preview shows zeros and a second apply moves nothing.
- **Reverse is exact.** It moves back only the receipt's rows that are still in
  the account they were moved to. Rows created in the target account after the
  move stay where they are; rows moved again since are reported as skipped.

## Refusals

The tool refuses, before writing anything, when:

- a repo is mapped twice;
- a session spans accounts: its tasks or home repo belong to repos that are
  unmapped or mapped to different accounts. Split the session, or map all its
  repos to one account;
- a planning document covers repos that do not all move to its session's
  account;
- a verification check would end up in a different account from its task or PR;
- a unique key would collide in the target account: a PR number, a coverage or
  readiness snapshot for the same commit, a patrol finding fingerprint, a
  document number, or a session slug (including tasks or documents in the
  target that already use the slug). Rename or remove one side first;
- the database has an account-scoped table the tool does not handle.

Reverse refuses on the same collisions in the account rows go back to.

## System cron selections

A system cron belongs to its account, so a moved repo named in a `selected`
list must follow the repo. The tool changes only the `repos` list:

- the repo is removed from the list of every cron in an account other than the
  target;
- if the target account has a stored row for the same cron id with
  `repoScope: "selected"`, the repo is added to its list.

It never creates, enables, disables or otherwise edits a cron; settings and
trigger history stay with their account. Preview lists each change. A cron whose
list becomes empty stays enabled and is reported with a warning. The receipt
records both lists (`cronSelections`; older receipts without it still reverse),
and reverse restores them exactly, skipping any list edited since the move.

## Order of operations

1. **Preview both sides.** Run the admin move script and this tool in preview
   mode with the same set of agents and repos. Fix every refusal before going
   further.
2. **Pause scheduled work.** Disable the agent crons (`shipwright-loop` and any
   repo crons) of every agent that is moving or that works on a moved repo, and
   disable system cron definitions (`POST /system-crons/:id/disable`) so the
   admin scheduler fires nothing. Wait for in-flight runs to finish: no task or
   PR for a moved repo should be `claimedBy` an agent (`GET /tasks?repo=...`,
   `GET /prs?repo=...`). A run still holding a claim writes under its old
   account after the move.
3. **Move the admin side** with the admin move script (accounts, members,
   agents, settings).
4. **Move the task data** with `--apply --receipt`. Copy the receipt out.
5. **Check**: a preview with the same mapping shows all zeros, and an agent in
   the target account sees the moved sessions and tasks.
6. **Resume**: re-enable the crons and system cron definitions. A system cron
   with `repoScope: "all"` fans out to every repo the account's GitHub
   installation lists, so check that a moved repo is listed only for its new
   account.

Admin first, task data second: agents read task data through their account, so
for a moment between steps 3 and 4 a moved agent sees no tasks for its repos.
With work paused that is harmless, and it is easier to recover from than the
reverse order (task data in an account whose agents and members are not there
yet).

## Recovery when only one side succeeds

Each side is one transaction, so a side either fully moved or did not move at
all. Keep scheduled work paused until both sides agree.

- **Admin moved, task data refused or failed.** Nothing was written to the task
  store. Fix the refusal (or the error) and rerun the task-data apply. If the
  move must be abandoned instead, reverse the admin side with the admin move
  script.
- **Task data moved, admin failed.** Either rerun the admin move until it
  succeeds, or put the task data back with `--reverse RECEIPT --apply` and
  start over.
- **Apply failed after writing the receipt.** The receipt is written just
  before commit. If the commit then failed, nothing moved: a reverse preview of
  that receipt shows zeros, and a rerun of the apply is safe (with a new receipt
  path).
- **Receipt lost.** Rerunning the forward apply is always safe. To undo
  without a receipt, write a mapping that sends the repos back to their old
  account; note this moves every row for those repos, including ones created
  after the move.
