---
name: plan-session
description: Engineer planning pass — the way new work becomes tasks. Reads the product spec, explores the codebase, flags complexity, and produces a task queue
arguments:
  - name: repo
    description: Optional, two-argument form only — the repo to plan work for, in org/repo format (e.g., app-vitals/shipwright). For a new session it is home and sole target; for an existing session it is added as a target.
    required: false
  - name: session
    description: A short slug for this planning session (e.g., may-billing-refactor). Used to group tasks and PRs.
    required: true
  - name: repos
    description: Optional `--repos a,b` — extra org/repo targets for this pass, unioned with the repos of the session's unplanned specs
    required: false
  - name: account
    description: Optional `--account id` — the account that admin-token writes (lock, spec documents, plan) land in; agent tokens ignore it. See Step 0.1a
    required: false
  - name: owner
    description: Optional `--owner email` — the requester recorded as the session owner when the session is new (never written to a file; see Step 0.4 for the full order)
    required: false
---

# Plan Session: {% args %}

> **Task store setup:** This command appends planned tasks to the Shipwright task store. If `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is missing, invoke `{% cmd shipwright:task-store %}` for setup instructions.

**Form:** `{% cmd shipwright:plan-session %} {session} [--repos a,b] [--owner email] [--initiative id] [--account id]`. The two-argument form `{repo} {session}` (used by the autonomous dispatcher) keeps working: for a new session that repo is home and sole target; for an existing session the stored home repo wins and the named repo is added as a target.

Parse `{% args %}` to extract:
- **repo** (two-argument form only): the first positional argument when two are given
- **session**: the last positional argument (the only one in the new form)
- **`--account id`** (optional): the account for admin-token writes; see Step 0.1a
- **`--repos a,b`** (optional): extra `org/repo` targets for this pass; see Step 0.2
- **`--owner {email}`** (optional): sent once as `plan.owner` when the session is new; when absent the owner is resolved per Step 0.4 (never from `git config user.email`)
- **`--autonomous {task-id}`** (optional): the id of the originating PRD task in the task store — the one recorded as `kind: "prd"`. `{task-id}` is used by Step 4 and Step 5 for the hard-contradiction PATCH-to-blocked escape hatch, and by Step 6b as `closes`. Step 6b's `closes` is the close-out: the task becomes `done` only when the plan POST succeeds. Under `--autonomous` the spec is registered in Step 1 without `originTaskId` and re-registered with `originTaskId` after Step 6b succeeds, which on the already-closed task only links `specDocumentId`. **When `--autonomous` is present, `repo` and `session` are always passed explicitly by the machine dispatcher invoking this mode** — the single-argument auto-detect-and-confirm flow below does not apply and must not run in this mode.
- **`--initiative {task-id}`** (optional): the id of an `initiative` or `idea` task in the task store that this planning session fulfils. Sent as `closes: {taskId}` in the Step 6b plan POST, which closes that task and links the plan. `--autonomous {task-id}` takes precedence when both are passed (`closes` names one task). Without either, nothing is closed.
- _(no arguments)_: respond `[silent]` and stop immediately — no repo auto-detect, no
  task-store queries, no planning work. This command always targets one explicitly-named
  planning session; it never self-selects work.

**If `{% args %}` is empty, respond `[silent]` and stop** — do not run `git remote get-url origin`,
do not print the auto-detect warning, do not wait for confirmation. A `session` slug is required
and cannot be inferred, so there is nothing to plan. This matches the no-target behavior of the
other loop-driven pipeline commands (`dev-task`, `review`, `patch`, `merge`) and is what makes a
standalone `shipwright-plan` cron (whose stored prompt is a bare `{% cmd shipwright:plan-session %}` with
no target, dispatched only when `shipwright-loop` is disabled) silently inert rather than kicking
off an untargeted planning session against whatever repo the working directory happens to be.
The single-argument auto-detect-and-confirm flow below applies only when a `session` slug **is**
supplied.

**If only one argument is provided** (a positional one, and `--autonomous` was not passed), treat it as `session`. Read the session first (Step 0.1): an existing session's stored home repo is used and nothing below runs. For a new session, auto-detect `repo`:
1. `git remote get-url origin` → parse the `org/repo` value, stripping trailing `.git`. Preserve the full owner/repo value — do not strip it down to just the repo segment. This is the `repo` value used for the task-store `repo` field.
2. Fallback (only when the remote parse fails): `basename $(git rev-parse --show-toplevel)`. In this fallback case there is no owner segment, so `repo` and `repo-slug` end up the same bare value.
3. Derive `repo-slug` from `repo`: the last path segment, lowercased — e.g. `app-vitals/shipwright` → `shipwright`. Use `repo-slug` for all local filesystem path references.

Then print:
```
⚠ Auto-detected repo: {repo}
This will be written to every task in the task store. /dev-task uses it to name
the worktree and to open the PR. When your current checkout is that repo,
/dev-task works from it; otherwise it looks for the source tree under
${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}. Confirm it is correct before proceeding.
```
Wait for user confirmation before continuing to Step 1.

This is the engineering planning pass. The product spec (what and why) is already done — either from `/prd` or handed in directly. This session translates that spec into a concrete technical design and task queue.

**Input:** the session's unplanned specs (documents of kind `spec` with `planned: false`), each at `planning/{session}/` in the home repo — a legacy `PRODUCT-SPEC.md` is spec 1, later specs are `SPEC-NNNN.md` (or a roadmap session's next phase, written as a short spec in Step 0.5a; or a verbal description if none exists; under `--autonomous`, the originating task's `description` is materialized as the spec — see Step 1)
**Output:** Tasks in the task store, ready for `dev-task` to execute

---

## Chat Message Rules (CSM-2.3)

Interactive mode only; `--autonomous` runs have no human and are unchanged. This session often runs in a chat surface (Slack, a phone). Every message you send that needs a reply follows these rules; `planning/{session}/PLAN.md` and the plan PR keep full detail, so nothing is lost by being brief in chat:

- **Ask last.** The ask is the final line of the message, never buried mid-message. Where the answer is a choice, number the options: `Look right? 1 yes / 2 adjust`.
- **One decision per message.** Never stack two questions.
- **Fits one phone screen** — about 8-10 lines. Cut before you wrap, and point to `PLAN.md` or the PR for the rest instead of pasting it.

## Public-repo writing guidance

When the target repo is public, use generic names in plans, task text, branches, commits, PRs, code and test data. Never name clients, employers or internal systems. Keep such terms out of branch names, commit subjects and PR titles/bodies before pushing: checkout and CI steps print them in public-visible logs.

## Step 0: Resolve Session, Specs and Repos

Runs before any planning work; within it only Step 0.5a writes planning files. Use `$SHIPWRIGHT_TASK_STORE_URL` and `Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN` for every call.

**0.1 Session read.** One call: `GET /sessions/{session}`. A `404` means a new session. For an existing session the response carries `homeRepo`, `ownerId` and `documents[]`; each document has `id`, `kind`, `number`, `path`, `repos`, `prUrl` and, for specs, `planned`. Everything below (home repo, the specs to plan, the spec ids) comes from this one response — there is no separate documents, session or `planned=false` list call.

**0.1a Account.** Agent tokens never need it: the store always writes to the agent's own account. With an admin token the store picks the account: `?accountId=` when sent, else the deployment's only account, else the one account every repo of the write resolves to; otherwise it answers `422` (or `503` when its account lookup failed) with `error`, `reason` and `accountIds` and writes nothing. Take the account named by `--account` or the user, else the 0.1 response's `accountId` for an existing session, else none, and set `{account-query}` to `?accountId={account}` (empty when none) on the lock, any spec `POST /documents` and the plan POST. A `422` on the 0.1 read itself means several accounts hold the slug. On any `422` or `503` show the `error`, ask which of `accountIds` to use (or for an account id when the list is empty), set `{account-query}` and retry; under `--autonomous` block the originating task with `plan_session_account_unclear` (`reasonCode` `precondition_missing`) instead of asking, and write nothing.

**0.2 Home repo, specs and target repos.** For an existing session its stored `homeRepo` wins; in the two-argument form the named repo is added as a target. For a new session the named (or auto-detected and confirmed) repo is home and, in the two-argument form, sole target. `{home}` below is the resolved home repo. The specs to plan are the `documents` with `kind: "spec"` and `planned: false`; read each one's content from git at its `path` in the home repo. With no unplanned specs and a human is present, ask what to add (point to `{% cmd shipwright:prd %}` for a full spec, or collect a short description as in Step 1); under `--autonomous` the spec arrives through Step 1's materialization. A session with a roadmap is the exception: ask nothing here, since Step 0.5a takes its next phase. Target repos are the union of the unplanned specs' `repos` and `--repos`, plus `{home}`; each task's `repo` must be one of them. A repo outside the token's scope is rejected by the plan POST itself (`403`) — there is no separate scope check.

**0.2a Session slug.** For a **new** session (the read in 0.1 returned 404), validate `session` against `^[a-z][a-z0-9-]{0,63}$` before anything else runs — in particular before the Step 0.5 lock is acquired. An invalid slug is never truncated or rewritten: stop, write nothing, and ask for a different name (`⚠ Session slug '{session}' must match ^[a-z][a-z0-9-]{0,63}$ (lowercase, starts with a letter, at most 64 characters). Choose a different name and re-run.`). Under `--autonomous` block the originating task with `plan_session_invalid_session_slug` (`reasonCode` `precondition_missing`) instead of asking. Existing sessions are grandfathered and skip this check.

**0.3 Checkouts.** Each target repo is explored from its checkout under `${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}` (the current checkout counts for the repo it is). A missing checkout stops the run naming the repo — nothing is written.

**0.4 Owner.** Only a **new** session needs one: resolve it in this order, first hit wins: `--owner`; then an email the user asked the agent to remember (keyed to the Slack sender when there is one); then the sender email in the `[Name <email>]:` prefix of the requesting message; then, only in a local interactive run, ask and offer to remember the answer; otherwise blank. Never use `git config user.email`. A missing owner never blocks the run. Send it once as `plan.owner` in the Step 6b plan POST (omit it when blank). Under `--autonomous` skip the order: use the session's existing owner, else leave it blank — no human is there to ask, and the originating task's owner is not consulted. An existing session already has its owner — send nothing; to change it use `PATCH /sessions/{slug}`. Owners live on the session only: never send a task `owner`. The owner is held for task-store calls only and is never written to a committed file (plan, spec, branch, PR title or body). Show `Home repo`, `Repos` and `Specs` in the orientation below so the human can correct them.

**0.4a Docs worktree.** Before the lock or any plan/spec read, create or resume the session's docs worktree. Every planning file is read from and written to it — never the current checkout — and it is the `--worktree` the Step 6c script receives. Same conventions as `review` / `dev-task` ([worktree-recovery.md](../../references/dev-task/worktree-recovery.md)); `{home-repo}` is the home repo's checkout from 0.3 (`${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}`):

```bash
DOCS_WT="${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}"
DOCS_BRANCH="docs/plan-{session}"
git -C "{home-repo}" fetch origin
git -C "{home-repo}" worktree prune
# branch: skip docs PRs that are done, like open-docs-pr.ts (a closed one is kept until the next has a PR)
pr_state() { (cd "{home-repo}" && gh pr list --head "$1" --state all --json state --jq '.[0].state // empty') 2>/dev/null; }
n=2
while [ "$n" -le 50 ]; do
  NEXT="docs/plan-{session}-$n"
  case "$(pr_state "$DOCS_BRANCH")" in
    MERGED) ;;
    CLOSED) [ -n "$(pr_state "$NEXT")" ] || break ;;
    *) break ;;
  esac
  DOCS_BRANCH=$NEXT; n=$((n+1))
done
if [ -d "$DOCS_WT" ]; then
  CUR=$(git -C "$DOCS_WT" rev-parse --abbrev-ref HEAD 2>/dev/null)
  case "$CUR" in
    "docs/plan-{session}") K=1 ;;
    "docs/plan-{session}-"*) K=${CUR#"docs/plan-{session}-"} ;;
    *) K= ;;
  esac
  case "$K" in
    ''|*[!0-9]*) ;;   # unrelated branch: the check below stops
    *) if [ "$K" -ge $((n-1)) ]; then DOCS_BRANCH=$CUR   # resume it
       else DOCS_WT="$DOCS_WT-$((n-1))"; fi ;;           # its PR is done: leave that worktree alone
  esac
fi
if [ ! -d "$DOCS_WT" ]; then
  # a linked worktree (never the main checkout, listed first) may already hold the branch
  HELD=$(git -C "{home-repo}" worktree list --porcelain |
    awk -v b="branch refs/heads/$DOCS_BRANCH" '/^worktree /{p=substr($0,10); i++} $0==b && i>1{print p}')
  if [ -n "$HELD" ]; then DOCS_WT=$HELD
  elif git -C "{home-repo}" show-ref --verify --quiet "refs/heads/$DOCS_BRANCH"; then
    git -C "{home-repo}" worktree add "$DOCS_WT" "$DOCS_BRANCH"
  elif git -C "{home-repo}" ls-remote --exit-code --heads origin "$DOCS_BRANCH" >/dev/null 2>&1; then
    git -C "{home-repo}" worktree add "$DOCS_WT" "origin/$DOCS_BRANCH" --track -b "$DOCS_BRANCH"
  else
    git -C "{home-repo}" worktree add "$DOCS_WT" origin/main -b "$DOCS_BRANCH"
  fi || exit 1
fi
CUR=$(git -C "$DOCS_WT" rev-parse --abbrev-ref HEAD 2>/dev/null)
if [ "$CUR" != "$DOCS_BRANCH" ]; then
  echo "⚠ $DOCS_WT is on '$CUR', not $DOCS_BRANCH. Stopping — move or remove it yourself and re-run."; exit 1
fi
# fast-forward only when clean (no-op when origin has no such branch)
[ -z "$(git -C "$DOCS_WT" status --porcelain)" ] && git -C "$DOCS_WT" merge --ff-only "origin/$DOCS_BRANCH" 2>/dev/null
echo "DOCS_WT=$DOCS_WT"
echo "DOCS_BRANCH=$DOCS_BRANCH"
```

The branch is `docs/plan-{session}`, or `docs/plan-{session}-{n}` once the earlier docs PR merged. An existing worktree for the branch (here or at another linked path) or a local branch is reused with its files (fast-forwarded only when clean); a branch only on the remote is checked out tracking it; otherwise it starts from `origin/main`. **Never force-remove it** — no `worktree remove --force`, no deleting or resetting a branch; a worktree on a different branch stops the command with the message above and nothing is written. Shell variables don't persist between calls: use the printed `DOCS_WT` wherever `$DOCS_WT` appears below (every `planning/{session}/…` path and Step 6c's `--worktree`), and the printed `DOCS_BRANCH` as the docs branch.

**0.5 Planning lock.** Before reading the plan (Step 1) take the session's planning lock so two passes never interleave. The lock is self-expiring (15 minutes) and the current holder re-acquiring just extends it. There is no release step: the Step 6b plan POST releases the lock for `holder` on success, and an abandoned pass simply lets it expire.

```bash
# plan-lock
SESSION="{session}"
ACCOUNT_QUERY="{account-query}"
BODY=$(mktemp)
CODE=$(curl -s -o "$BODY" -w '%{http_code}' -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/sessions/$SESSION/lock$ACCOUNT_QUERY")
case "$CODE" in
  200) echo "PLAN_LOCK=acquired"
       echo "PLAN_LOCK_HOLDER=$(jq -r .holder "$BODY")" ;;
  422) echo "PLAN_LOCK=account_unclear"
       echo "⚠ $(jq -r .error "$BODY") — choose one of: $(jq -r '.accountIds | join(", ")' "$BODY")" ;;
  404) echo "PLAN_LOCK=none (session has no row yet — planning without a lock)" ;;
  409) echo "PLAN_LOCK=held"
       echo "⚠ Session $SESSION is already being planned by $(jq -r .holder "$BODY") (locked since $(jq -r .acquiredAt "$BODY"), expires $(jq -r .expiresAt "$BODY")). Stopping — retry once that pass finishes." ;;
  *)   echo "PLAN_LOCK=unavailable (HTTP $CODE) — planning without a lock" ;;
esac
```

On `PLAN_LOCK=held` **stop**: print the holder and time it reported and write nothing. On `PLAN_LOCK=account_unclear` choose the account as in Step 0.1a and re-run the lock. A missing session row (404), or an unreachable lock endpoint, never blocks — there is nothing to race on a brand-new session. Keep `PLAN_LOCK_HOLDER` (when acquired) and send it as `holder` in the Step 6b plan POST; leave `holder` out when no lock was acquired.

**0.5a Roadmap.** Interactive runs only; under `--autonomous` skip the whole step. Read `$DOCS_WT/planning/{session}/ROADMAP.md`, in the format of `{% plugin_root %}/references/roadmap-format.md`. The docs worktree can lag the default branch: compare with `git -C "$DOCS_WT" diff origin/main -- planning/{session}/ROADMAP.md`, carry anything newer on `origin/main` into the worktree copy, and ask if it is unclear which is newer. No roadmap in either place: continue to Step 1; nothing else in this step applies. With one:

1. **Recheck against main.** For every phase not `done` or `dropped`, compare its scope with `origin/main` of its repos (fetch in the checkout first) and, for a `planned` phase, with its tasks (`GET /tasks?session={session}`; the `PLAN.md` pass that planned the phase lists their ids). A later phase's repo with no checkout: say so and skip that check, don't stop.
2. **Update status.** `planned` -> `done` when its tasks are all closed and main has the scope. Say what changed.
3. **Propose changes to later phases** (scope, order, dependencies, a new or unneeded phase), one decision per message. A change in scope or order needs the user's approval before editing; a declined change leaves the roadmap as is. Answered open questions move to Decisions.
4. **Pick the phase.** With unplanned specs: plan those as usual, pick no phase and skip items 5-7 (the phases they cover are marked `planned` after Step 6b). Otherwise the next phase is the first in Order with status `not planned`; if it depends on a `not planned` or `dropped` phase, propose a fix first. No `not planned` phase left: say so, open the docs PR if `ROADMAP.md` changed (`bun "{% plugin_root %}/scripts/open-docs-pr.ts" --session "{session}" --worktree "$DOCS_WT" --file "ROADMAP.md" --title "docs(planning): update {session} roadmap"`, no `--doc`), and stop.
5. **Clarify only where this phase needs it:** open questions marked for this phase or earlier, and gaps that would change its design. Don't reopen Decisions or run prd's questions; if nothing is unclear, ask nothing. Then one confirm, ask last: `Phase {N}: {name} — {one-line scope}. Plan it? 1 yes / 2 adjust`.
6. **Write its short spec** in the docs worktree as the session's next spec file: `PRODUCT-SPEC.md` when the session has no spec yet (spec 1), else `SPEC-{NNNN}.md` (highest + 1, zero-padded); never overwrite an existing spec. That file's number is the spec number `{S}`, which can differ from the phase number `{N}` (e.g. phase 1 is spec 1 and phase 2 is dropped: phase 3 is `SPEC-0002.md`, so `{S}` is 2). Keep it compact: title `# {Name} — Phase {N}: {phase name}`, **Date** / **Session** / **Repos**, then `## Goal`, `## Scope` (in / not in this phase), `## Decisions` (those that bear on it, including answers just given), `## Lands Safely` and `## Success Criteria`. Point to any earlier spec that covers the phase in more detail, and never write the owner/email. Register it with `POST $SHIPWRIGHT_TASK_STORE_URL/documents{account-query}` and `{"session": "{session}", "kind": "spec", "number": {S}, "repo": "{home}", "path": "{repo-relative spec path}", "repos": [{phase repos}]}` (the spec number, never the phase number: the store upserts on session, kind and number) plus the run stamp from `bun run "{% plugin_root %}/scripts/stamp.ts"` (register without it if the script fails). Keep the returned id for Step 6c; a failed registration stops the run (the plan POST needs it). For a new session, registration creates the session row, so run the Step 0.5 lock now. No owner here: Step 6b sends `plan.owner`.
7. **Plan only this phase.** That spec is the pass's only spec (it is `specs[]`, and every task's `specNumber` is `{S}`); target repos are its repos, `--repos` and `{home}` (apply Step 0.3 to them). Later phases are context and get no tasks.

---

## Step 1: Load Context

1. Read `{% context_file %}` for each target repo from its worktree if available, otherwise read from `${SHIPWRIGHT_REPO_DIR:-$HOME/src}/{repo-slug}/`
2. Glob each target repo's structure to understand the codebase layout
3. Check for any existing tasks in this session to avoid duplicates. Under `--autonomous {task-id}`, set `AUTONOMOUS_TASK_ID` to `{task-id}` first; otherwise leave it unset and the filter is a no-op:
   ```bash
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks?session=$SESSION" \
     | jq --arg t "${AUTONOMOUS_TASK_ID:-}" '.tasks | map(select(.id != $t))'
   ```
   The response is a paginated envelope — unwrap `.tasks` to get the array. The `select(.id != $t)` drops the originating PRD task in autonomous mode: it shares this session slug because it is the session's *input*, not a duplicate of the work it produces. If the result is non-empty, print the existing task IDs and skip re-adding them. When re-planning changes the scope, acceptance criteria or dependencies of an existing task, PATCH it only if its status is still `pending`. For any other status (`in_progress`, `pr_open`, `merged`, `released`, `deployed`, `done`, `blocked`), leave it unchanged and add a follow-up task that depends on it. Re-read each task's status right before every PATCH. When adding to a session, take the existing id stem (the session slug for a new session, the legacy prefix for an older one) and the highest milestone number `N` from these ids (`{STEM}-{N}.{M}`) for Step 5.
4. Scan for open tasks from prior sessions that may be prerequisites for this work:
   ```bash
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks?state=open" | jq --arg s "$SESSION" \
     '.tasks // [] | map(select(.session != $s)) | unique_by(.id)'
   ```
   If the result is non-empty, print a brief summary before the orientation header:
   ```
   ⚠ Open cross-session tasks ({count}):
   {ID} [{status}] — {title}  (session: {session_slug})
   ...
   Keep these in mind when designing the dependency map in Step 5 — new tasks may depend on them.
   ```
   If empty, continue silently. These IDs are valid `dependencies` values in Step 5.
5. Build `specs[]` from Step 0.2 — each `{number, path, content}`, the primary input. A legacy `PRODUCT-SPEC.md` is spec 1
6. Read the session's existing plan, if any — after the lock from Step 0.5 is held — from the docs worktree from Step 0.4a: `$DOCS_WT/planning/{session}/PLAN.md` (the worktree is on the open docs branch, fast-forwarded, so it already holds the latest pass). A `PLAN.md` that exists but carries no `## Pass {n}` headings is a legacy plan and counts as **plan 1** (pass 1). Set `PASS_NUMBER` to the highest pass number found plus one (`1` when there is no existing plan). Earlier passes' tasks, design and Decision Log are context — never re-plan them.

### `--autonomous` Mode

When `--autonomous {task-id}` was passed, the spec arrives through the originating task record, not through a human. Run this between 1.5 and the orientation header:

1. If `$DOCS_WT/planning/{session}/PRODUCT-SPEC.md` already exists in the Step 0.4a docs worktree, use it as-is and continue to the orientation header.
2. If the file does not exist, fetch the originating PRD task and materialize the spec from its `description`:
   ```bash
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" | jq -r '.description // ""'
   ```
   Submitters (e.g. an external `submit-prd` gateway) prefix the spec with the instruction line `Commit as PRODUCT-SPEC.md and run {% cmd shipwright:plan-session %}.` — strip that line and any blank lines that follow it. Write what remains as **the session's next spec file** in the docs worktree (Step 6c stages only what is already in `$DOCS_WT`): `$DOCS_WT/planning/{session}/PRODUCT-SPEC.md` when the session has no spec yet (spec 1), otherwise `$DOCS_WT/planning/{session}/SPEC-{NNNN}.md` where `NNNN` is the highest existing spec number plus one, zero-padded (create the directory if needed; never overwrite an existing spec). Register it with `POST $SHIPWRIGHT_TASK_STORE_URL/documents{account-query}` and `{"session": "{session}", "kind": "spec", "number": {N}, "repo": "{home}", "path": "{spec path}"}` (no `originTaskId` here) plus the run stamp from `bun run "{% plugin_root %}/scripts/stamp.ts" --autonomous` (merge its `pluginVersion`, `model` and `ranBy` into the body; if the script fails, register without it), where `{spec path}` is the repo-relative `planning/{session}/…` path (no `$DOCS_WT` prefix, like the plan document's `path`); it is spec number `{N}` of this pass's `specs`. `originTaskId` is deliberately not sent here: the store would close the open `prd` task (`done`) at registration, before any plan exists, and a later failure (crash, timeout, failed validation, failed plan POST) would leave it `done` with a spec and no plan, which the loop never retries. The task stays `pending` until Step 6b's `closes` closes it in the same transaction as the plan; Step 6b then re-registers this spec with `originTaskId` to link `specDocumentId` (see the end of Step 6b), so keep `{N}`, `{spec path}` and this body for that call. When Step 6b writes the tasks file, every task must name this spec in `specNumber` (the `number` registered here) so the store links each task to the right spec. From here on it is the primary input for Steps 2–5, exactly as if `/prd` had written it.

   **Owner.** Per Step 0.4 under `--autonomous`: the session's existing owner, else blank. Do not inherit from the originating task; a missing owner never blocks the run.
3. If the description is missing, or blank after stripping, there is nothing to plan and no human to ask. Block the task and stop:
   ```bash
   curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
     -H "Content-Type: application/json" \
     "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
     -d '{"status": "blocked", "blockedReason": "plan_session_autonomous_no_spec: no planning/{session}/PRODUCT-SPEC.md in the worktree and the task description is empty", "reasonCode": "precondition_missing"}' | jq .
   ```
   Print `⚠ Task {task-id} has no spec to plan from — blocked for human triage (plan_session_autonomous_no_spec).` and stop. Do not continue to Step 2.

The interactive fallback below — asking **"What are we building?"** — must never run under `--autonomous`; there is no one to answer it. (The originating task `{task-id}` is already excluded from 1.3's duplicate scan by that step's own `select(.id != $t)` filter — no further action here.)

Present a condensed orientation — a headline plus 2-3 lines (Chat Message Rules), no banner:

```
PLAN SESSION: {session} — {home}, specs {numbers planned / none found}
Repos: {target repos}
{If found: one sentence on what's being built}
{If not found: "No PRODUCT-SPEC.md found — I'll ask for a description."}
```

Keep `Home repo`, `Repos` and `Specs` visible so the human can correct them (Step 0.4).

If no spec exists (and `--autonomous` was not passed — see the `--autonomous` Mode subsection above), ask: **"What are we building?"** and collect enough to proceed. Keep it brief — this is an engineering session, not a discovery session.

### Resolve the configured plan-session subagent (PSM-1.2)

Runs once here, after the spec is loaded. Fetches the agent's configured phase-methodology
override for the plan-session phase (PMC-1.1) off the same `GET /agents/{id}/config` endpoint
`review.md`'s Step 4 and `patch.md`'s Step 1 already use — same endpoint, same auth header,
just a different field. Best-effort and fail-soft: any failure here is never a hard stop.

```bash
PLAN_SESSION_SUBAGENT_TYPE=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq -r '.phaseMethodology["plan-session"] // empty')
```

**Fail-soft to the built-in path, not fail-open to an unvalidated dispatch.** When
`.phaseMethodology["plan-session"]` is absent or `null` (the jq `// empty` default), or the
curl fails outright, `PLAN_SESSION_SUBAGENT_TYPE` is empty and **Steps 2 through 5.5 run
unchanged, exactly as they do today** — same codebase exploration, same design loop, same
task breakdown, same HITL scan. An empty value never means "dispatch something else"; it
means "run the built-in decomposition."

**There is no built-in `{% include subagent-type %}` fallback name here.** Unlike `review.md`, whose
built-in default (`shipwright:code-reviewer`) is itself a dispatchable subagent, this
command's built-in decomposition is not itself a dispatchable subagent — Steps 2 through 5.5
are a multi-step flow the main agent thread runs inline in this session (reading code,
proposing designs, iterating with a human or applying autonomous defaults). So the empty
value is the built-in path, not a name to dispatch.

**When `PLAN_SESSION_SUBAGENT_TYPE` is non-empty**, skip Steps 2 through 5.5 entirely and
jump to the **Configured Methodology Dispatch (PSM-1.2)** section that follows Step 5.5, then
continue to Step 6 from there.

---

## Step 2: Explore the Codebase

**Load test layer definitions first.** Before mapping the spec to source code, check whether `docs/test-readiness/test-system.md` exists in the repo worktree. If it exists, read it and extract the layer definitions (unit, integration, smoke, e2e) — you will use these in Step 4 and when writing acceptance criteria in Step 5. If the file is absent, use these defaults:

- **unit** — isolated logic: no I/O, no DB, no network; pure function or class in memory
- **integration** — real external dependencies: real DB (Docker), recorded fixture clients for external HTTP; inject test doubles via DI — never `mock.module()` or `global.fetch`
- **smoke** — critical-path HTTP flows exercised via Hono's in-process `app.request()` driver; no real socket
- **e2e** — full user journeys in a real browser (Playwright); real HTTP, multi-step flows

If the spec has a Source Map (per-feature list of existing files each feature touches), seed file exploration from it — read those files first before globbing broadly. This avoids re-deriving what the PRD session already identified. If a feature's Source Map is absent or empty, fall back to the full glob-and-search approach below.

Map the spec to the codebase across four layers. For each layer that the spec touches:

**Business logic** — find where the relevant rules/behaviors currently live; identify what's new vs. what's changing
**Views/UX** — find the affected components or pages; understand the current rendering patterns
**APIs** — find the relevant endpoints and their handlers; note request/response shapes that will change
**DB** — find the schema files and any existing migrations; understand the current data model

For each layer:
1. Read the files most likely affected
2. Look for existing patterns to reuse (functions, types, abstractions)
3. Identify what's NEW vs what's a MODIFICATION

**Flag complexity risks as you go** — call these out before proposing a design:
- Tightly coupled code that's hard to extend without broader refactoring
- Missing abstractions that would need to be built first
- Features that look simple in the spec but are disproportionately complex in the code
- Cross-layer dependencies that constrain the order of implementation
- Anything in the spec that would introduce unjustified complexity — surface it and suggest a simpler alternative

Example flags:
- "⚠ This touches the auth middleware which is shared across all routes — higher risk than it appears"
- "⚠ The spec adds X to the billing API but the billing service has no test coverage — any change here is risky without tests first"
- "⚠ This feature requires a new abstraction that doesn't exist yet — adds ~2h of foundational work before the feature itself"

**Data-backfill migrations need a live-data check, not just a design review.** If a task involves a migration that assigns or attributes existing rows by pattern-matching a column (mapping an existing value to a new one), flag that the task's acceptance criteria must require querying the live table for its actual distinct values and confirming every distinct group is covered — not just checking the mapping against docs/config/API references. Test fixtures for that migration must be seeded from the same live-distinct-values check. A mapping that looks complete against documentation can still miss a real data shape that only a live query would surface.

This is likely **HITL** — see the conditional judgment step in Step 5.5.

**Breaking Change Scan** — apply the definition, consumer enumeration and safe patterns in [breaking-changes.md](../../references/breaking-changes.md). For any rename, removal, behavior substitution, published contract or build/release change in the spec, list every consumer with `file:line` before proposing tasks. For a constraint addition on a populated table, verify backfill completeness against live data instead of grepping. A task that drops the old interface while leaving consumers on the old code creates a broken intermediate state that cannot be deployed safely.

**Sufficiency and safe-removal claims need an enumerated, verified call set.** When a spec or task claims that a narrower credential, scope or permission is sufficient, or that a caller or route can be removed, enumerate the consumer's full call set before accepting the claim: grep its client code for every path it requests (cite `file:line` for each), then check each call against the real handler gate and any middleware allowlist — never against route descriptions or docs, which can lag the code. Write the enumeration table (path, `file:line`, handler gate, allowlist result) into the plan.

Flag only what [breaking-changes.md](../../references/breaking-changes.md) defines as breaking; additions are safe.

### Repo Patterns

Once the files the plan touches are mapped (paths the plan will create count too), and before the Step 4 design, read the merged patterns for each target repo that has such files, from its checkout (Step 0.3). The merged set is the plugin defaults plus the repo's `.shipwright/patterns/*.yml` ([patterns-schema.md](../../references/patterns-schema.md)):

```bash
bun -e 'const { loadPatterns, PLUGIN_DEFAULTS_DIR } = await import(process.argv[1]); console.log(JSON.stringify(loadPatterns({ repoRoot: process.argv[2], defaultsDir: PLUGIN_DEFAULTS_DIR })))' "{% plugin_root %}/scripts/patterns.ts" "{repo-checkout}"
```

A pattern **applies** when its `paths` globs match a touched file and its `applies_when`, if set, matches a repo file. Note each applicable one (`id`, `description`, `canonical_home`) and design to conform. Existing violations are debt: they need no exemption and no new task.

Patterns inform the plan and never block planning:

- **Load error** (non-zero exit): print one line naming the error (under `--autonomous`, also add it to the `## Decision Log`) and continue without pattern rules for that repo.
- **No pattern applies** (including a repo that declares none; the defaults still load there): say so in one line and continue.

Neither is a hard contradiction; never block the originating task or stop the run for them.

---

## Step 3: Research

Before raising any design decision with two or more viable approaches in Step 4, web-search current best practice for that choice. Prefer primary sources such as official docs, standards and well-known engineering references. Cite one or two in the decision message next to your recommendation. Skip the search only when an existing repo pattern or an approved decision already settles the choice, and say so.

Also search when the implementation approach isn't clear from the codebase. In either case, look into:
- What are the common approaches to this problem?
- Are there libraries that handle this, or is custom code the right call?

Bias toward the simplest solution that fits existing patterns. Summarize findings before moving to design.

---

## Step 4: Propose a Design

Work out a concrete technical design organized by layer. It is written in full to the plan (`PLAN.md`); in chat it is staged (see "Interactive staging" below), not pasted. The design covers:

**Business logic** — what rules/behaviors are added or changed and where they live in the code
**Views/UX** — what components or pages change and how
**APIs** — what endpoints change, what request/response shapes look like
**DB** — schema changes, migration approach

Also include:
- Specific files that will change
- How it integrates with existing patterns
- Any complexity risks from Step 2 and how the design addresses (or explicitly accepts) them
- **Per-layer test reasoning** — if the spec has a Testing Strategy section, adopt it directly rather than re-deriving: confirm the layer assignments make sense given the codebase findings in Step 2, note any disagreements, and proceed with the spec's strategy unless a concrete technical reason overrides it. If Testing Strategy is absent, derive it from scratch using the layer definitions loaded in Step 2.

Keep it simple. If two approaches exist, recommend one and explain why.
If the spec is ambiguous or silent on a decision that affects the design, state the assumption you're making and flag it explicitly for confirmation during this feedback loop — don't pick an interpretation silently.

Iterate on feedback. Do not move to task breakdown until the design is approved.

**Pattern exemptions.** The design needs one when it would introduce a violation of an applicable pattern (Step 2, Repo Patterns) on purpose: a false alarm or an intended grant. Raise each as its own design decision while the human is present: name the pattern id, file and reason, and offer conforming first as the recommended option (recommend the exemption only when conforming is not workable). An approved exemption becomes an acceptance criterion on the task that adds the code: `Add a patternExemptions entry to .shipwright/suppressions.yml for {pattern id} in {file} with a reason, approved by a person at review.` plan-session itself never writes `suppressions.yml` or a baseline, and a baseline is never the route for an exemption (baselines hold existing debt and only shrink).

**Interactive staging (CSM-2.3).** In interactive mode, do not paste the full design. Stage it:

1. **Open with a 3-line approach summary** — what changes, where it lives, how it fits existing patterns — and nothing else. Then move straight to the decisions.
2. **Raise each design decision or risk as its own message.** One decision per message: a headline, at most 3 bullets (the options, with your recommendation first and why), and the ask **last**, e.g. `Which approach? 1 {recommended} / 2 {alternative} / 3 other`. Wait for the answer before the next message. An assumption on a spec ambiguity counts as a decision: state it and ask `Confirm? 1 yes / 2 change`.
3. When no decisions or risks remain, close with `Design approved? 1 yes / 2 adjust` as the final line, then proceed to Step 5. The full design still goes to `PLAN.md` unchanged.

### `--autonomous` Mode

When `--autonomous {task-id}` was passed, this replaces the iterate-until-approved loop above with accept-first-pass: a flagged PRD is already trusted/complete — not a first-draft ambiguous spec — so there is no human in this loop to iterate with.

Apply a loose ambiguity bar with exactly two cases:

- **Soft ambiguity** — the spec is silent, vague, or offers multiple reasonable readings on a design decision, but a sensible default exists. Apply the default. Do not stall or ask a clarifying question — log it (see Decision Log below) instead of flagging for human confirmation.
- **Hard contradiction** — the spec's own requirements conflict with each other, or with a hard codebase constraint, in a way no default can resolve without guessing. Do NOT fabricate an answer or silently pick a side. Stop immediately:
  ```bash
  curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
    -d '{"status": "blocked", "blockedReason": "plan_session_autonomous_hard_contradiction: {one-line description}", "reasonCode": "plan_contradiction"}' | jq .
  ```
  Then stop the command entirely — do not proceed to Step 5.

**Decision Log:** every default applied under the loose ambiguity bar above is recorded as a bullet under a `## Decision Log` section appended to the design writeup, in the form `- {decision point}: defaulted to {choice} — {one-line reason}`. This log carries through into `planning/{session}/PLAN.md` when Step 6a writes the plan to disk — this is what satisfies "every auto-approval decision recorded in the PLAN.md artifact."

**Pattern exemptions:** no human is there to decide, so default to conforming. When the design cannot conform, record the pattern id, file and reason as a `## Decision Log` bullet and put the exemption criterion above on the task; a person still approves it at review. This is not a hard contradiction.

---

## Step 5: Task Breakdown

Break the approved design into tasks. Each task should be independently shippable (its own PR) unless they are explicitly bundled (see Bundles below).

Before writing tasks, load the principles file:

1. Check for a project-level override, per `references/principles-pattern.md` ("Resolution"): `.shipwright/principles.yml` merged by id over the default, else the deprecated `{% config_dir %}/principles.md` in full (print its deprecation notice), else `{% plugin_root %}/references/principles.yml`. Run the loader from the repo worktree: `bun "{% plugin_root %}/scripts/principles.ts" --default "{% plugin_root %}/references/principles.yml" --legacy-dir "{% config_dir %}" "$PWD"` (JSON: `source`, `notices`, `principles`, `disabled`). Print each `notices` entry (its `Deprecated:` line); if it exits non-zero, print its stderr and stop.
2. Print which source was used: "Using project config: `.shipwright/principles.yml`" or "No project config found. Using default principles."
3. Disabled principles are not applied.

Let its `architecture`, `testing`, and `security` domain entries inform each task's scope and acceptance criteria (e.g. respecting `architecture_layering` when splitting a task across layers, citing a relevant `security_*` principle entry when writing security-specific acceptance criteria, or citing the relevant `t*` testing entry when writing the test decision bullet below).

For each task:
- **ID**: `{session-slug}-{N}.{M}` — the stem is the session slug (e.g. `session-slug-task-ids-1.1`); when adding to a session, keep the existing id stem (the slug for a new session, the legacy prefix for an older one) and continue the milestone number — new milestones start at highest existing `N` + 1 (Step 1.3), with `M` restarting at 1 in each — instead of restarting at 1
- **Repo**: one of the session's target repos (Step 0.2), full `org/repo`; `{home}` when the task has no other target
- **Title**: a Conventional-Commit subject, `type: verb-first summary` (e.g., "feat: add billing schema migration"). dev-task uses the title verbatim as the PR title, which the repo's pr-title-lint checks. `type` must be one of `feat`, `fix`, `perf`, `revert`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`, chosen by the nature of the work: docs-only → `docs`; tests only → `test`; CI/workflow → `ci`; build/dependency → `build`; behavior change → `feat` or `fix`; refactor → `refactor`; otherwise `chore`
- **Description**: what to build, not how
- **Acceptance Criteria**: 2-5 bullet points — specific, testable (pattern rule criteria, below, are extra). Every task **must** include at least one test decision bullet that names: (a) which test layers are affected, (b) what tests are added (layer + scenario, e.g., "add integration test for X"), and (c) what existing tests are retired and why (be specific — "remove mocked unit test Y because real integration test now covers this path", not just "update tests"). If no test change is needed, state that explicitly and justify it. A task whose output asserts sufficiency, equivalence or safe removal must also carry an acceptance criterion naming the verification (the Step 2 call-set enumeration or equivalent check) and the evidence to record in the PR.
- **Dependencies**: which tasks must complete before this task is ready — task IDs from this session or from prior open sessions (listed in Step 1.4); empty if none. A docs task that makes a sufficiency, equivalence or safe-removal claim must depend on the task that widens or verifies it
- **Branch**: `feat/{id-lowered-dashes}-{first-3-words-kebab}` — or a shared branch name for bundled tasks (see below)
- **Layer**: API | Frontend | Database | Shared | Background | CLI
- **Hours**: rough estimate (1-8h; break tasks larger than 8h)
- **HITL**: `⚠ HITL` if the task is Type A (human executes directly) — see Step 5.5; omit otherwise
- **Complexity**: integer 1–5 — use the scoring table below
- **Model**: `haiku` | `sonnet` | `opus` — derived from complexity score (see table)
- **Priority**: `low` | `medium` | `high` — `medium` on every task unless the human explicitly asks for `high` in this session, either per task ("make X high priority") or as a session-wide default ("everything high") stamped on each task it covers; a per-task request overrides the session-wide default. Never choose `low` or `high` on your own judgment — `low` is valid in the contract but is never picked unprompted

**Pattern rules in acceptance criteria.** For each task whose files match an applicable pattern (Step 2, Repo Patterns), add one criterion per pattern stating the rule in plain words (from its `description`): `Pattern {id}: {rule}. Canonical home: {canonical_home}.` For an `exemplar` pattern, end with `Copy {canonical_home}.` instead; leave that sentence out when the pattern has no `canonical_home`. Add only the rules that apply to that task's files. These criteria do not count toward the 2-5. A path first named during breakdown is checked the same way, including for exemptions (Step 4).

### Complexity and Model Scoring

Assign a complexity score (1–5) and model tier to every task:

| Score | Signal | Model |
|-------|--------|-------|
| 1 | Single file, config/copy change, no logic, unit tests only | `haiku` |
| 2 | 1–2 files, straightforward logic, unit tests only | `haiku` |
| 3 | 2–5 files, standard feature, integration tests | `sonnet` |
| 4 | 5+ files, cross-layer, new patterns, integration + smoke tests | `sonnet` |
| 5 | Architectural, cross-layer, new abstraction, migration, or perf-sensitive | `opus` |

**Tie-breaking rules:**
- New abstraction required (interface, base class, shared module) → bump up one tier
- Pure modification of existing code (no new patterns) → stay at current tier
- When uncertain, prefer the lower tier — the planner can escalate in a follow-up plan revision if execution is blocked

**Bundle inheritance:** When tasks share a branch, all tasks in the bundle inherit the highest model tier among them. A haiku-tier task bundled with a sonnet-tier task runs at sonnet.

### Bundles

Tasks that are tightly coupled — where splitting into separate PRs would produce unreviable intermediate states or create unnecessary ceremony — can share a branch. Assign them the same `branch` value to co-locate them in one PR.

**When to bundle:** Changes across adjacent layers (e.g., DB migration + API + frontend for a single feature) where the reviewer needs all three in context, or tasks where sequential separate PRs would take longer than the coupling overhead.

**Dependency semantics for bundles:** A downstream task that lists an upstream bundle-mate as a dependency only requires it to reach `pr_open` (code on the branch) — not `merged`. This allows the execution cron to queue bundle-mates sequentially on the same PR without waiting for a merge gate.

**Unbundled branches:** A repo can list branches under `unbundled` in `.shipwright/branches.json` (`{"unbundled": ["branch", ...]}`). On a listed branch tasks are not a bundle: they serialize, one PR each. A same-branch `pr_open` dependency no longer satisfies a task (it must be merged), and the merge, patch and review gates check only the task that owns the PR, so a pending or blocked sibling does not hold it. Other branches keep the bundle gate. No branch is named in the plugin; it only reads the config.

**Branch naming for bundles:** Use a shared branch that describes the whole bundle, not one task: `feat/{session-slug}-{short-feature-slug}` (e.g., `feat/billing-db-api-frontend`).

**Deploy gate for bundles:** The merge phase holds until all tasks on the shared branch reach `pr_open` or beyond. A bundle PR will not be merged while any sibling task is still `pending`, `in_progress`, or `blocked`. This prevents shipping a PR that only contains half the bundle's work.

**⚠ `allow_auto_merge` bypasses the bundle gate.** GitHub's `allow_auto_merge` causes a PR to merge automatically as soon as checks pass — before the merge phase runs its bundle-completeness check. Repos that use bundles **must keep `allow_auto_merge` disabled** (the repository default). If you need auto-merge for a specific flow (e.g., automated changelog PRs driven by a dedicated workflow), use a PAT-driven merge step scoped to that workflow only, not a repo-wide setting. On 2026-06-16 a bundle shipped with an incomplete sibling because `allow_auto_merge` was temporarily enabled on the repo; the bundle gate never fired.

**Same-branch scheduling exclusivity is automatic — no dependency edge needed.** Bundle-mate tasks that share a `branch` but have no `dependencies` edge between them still never dispatch concurrently: `task-store/src/ready.ts`'s ready-filter excludes a pending task from the ready set whenever another task on the same branch is `in_progress` with a fresh claim, serializing same-branch siblings automatically. This means the Dependency Map (Step 5's summary table) can legitimately show no edge between two bundle-mates even though they still execute one at a time — don't read a missing edge as a scheduling bug. The complementary backstop for the explicit-task-id dispatch path (which bypasses the ready-filter entirely, since it targets a task id directly rather than pulling from the ready set) is `dev-task.md`'s Same-Branch Sibling Check — the two mechanisms cover different dispatch paths and are not redundant with each other.

### Dependency Map

Build the map in two forms. Both are written to `PLAN.md` only — they are not posted in chat (see Step 5's interactive presentation):

**1. Visual graph:**
```
[PRIOR SESSIONS]  ← include only if open cross-session tasks exist (Step 1.4)
  └─ {PRIOR-ID}: {title} [{status}]  (session: {prior_session})

[START]
  ├─ {STEM}-1.1: {title} (no deps)
  └─ {STEM}-1.2: {title} (no deps, depends on {PRIOR-ID} from prior session)
        └─ {STEM}-2.1: {title} (needs 1.1, 1.2)
              └─ {STEM}-2.2: {title} (needs 2.1)
```

**2. Summary table:**
```
Task         | Depends on  | Blocks | HITL
{STEM}-1.1 | —           | 2.1    |
{STEM}-1.2 | —           | 2.1    |
{STEM}-2.1 | 1.1, 1.2    | 2.2    | ⚠ HITL
{STEM}-2.2 | 2.1         | —      |
```

### Breaking Change Safety

Before finalizing the task list, check each task for the breaking changes flagged in Step 2. Each one must follow a safe pattern from [breaking-changes.md](../../references/breaking-changes.md): an atomic update, or add → migrate → remove as sequential tasks. For a constraint on a populated table, the constraint task depends on the backfill task, whose acceptance criteria require the live-data check, and only after that backfill has actually run and verified zero gaps, not just merged.

If a task has no breaking change, mark it: `Safe to deploy standalone: yes`.

**Dependency status gates (`@released` / `@deployed`).** By default a dependency edge is satisfied once the upstream task is merged (or `pr_open` for a same-branch bundle-mate). When a task needs the upstream work to be live — released or deployed — before it can start (for example a consumer in another repo that needs a published version of a producer's change), suffix that edge in `dependencies`: `{ID}@released` or `{ID}@deployed`. A flagged edge is gated on the dependency's `releasedAt` / `deployedAt` timestamp (status closed); `merged` with no timestamp does not satisfy it, and a `deployed` task that kept its `releasedAt` satisfies both gates. See [task-store.md](../../../../docs/task-store.md#per-edge-status-gates) for the exact semantics.

**Required verification before emitting a flagged edge.** A gate on a status that tasks in the dependency's repo never reach would block the task forever. Before writing `{ID}@released` or `{ID}@deployed`, query the task store (`GET /tasks?repo={dependency repo}`) and confirm that tasks in the dependency's repo actually reach that status, e.g. a recent task there with a non-null `releasedAt` (for `@released`) or `deployedAt` (for `@deployed`). If you cannot confirm it, emit a plain edge (`{ID}`) instead and say so in the plan — in the Dependency Map or, under `--autonomous`, the `## Decision Log` — naming the edge and why the flag was dropped. Repo-specific release or migration guidance belongs in that repo's {% context_file %}, not here.

**Contract-change pairing (optional, config-driven).** Skip this step unless both hold: the repo being planned has a `.shipwright/contract.json` that lists contract paths (`{"paths": ["..."]}`, [schema](../../references/schemas/contract.schema.json)), and both `DOWNSTREAM_CONSUMERS_URL` and `DOWNSTREAM_CONSUMERS_KEY` are set in the environment. If either is missing, plan exactly as before and add nothing.

For each task whose files or description touch a path listed in `.shipwright/contract.json`:

1. Ask the lookup for the downstream repos: `curl -sf -H "Authorization: Bearer $DOWNSTREAM_CONSUMERS_KEY" "$DOWNSTREAM_CONSUMERS_URL/api/consumers?upstream={org/repo being planned}"`. Each returned entry names a repo and the bump branch that repo uses. A failed lookup or an empty result means no consumer tasks; note the failure in the Dependency Map (or the `## Decision Log` under `--autonomous`) and continue.
2. Emit one consumer task per returned repo. Set its `repo` to the returned repo and its `branch` to the returned bump branch (never invent a branch). It does the dependency bump and the adaptation to the change in one PR.
3. Set its `dependencies` to the originating task as `{ID}@released`, written after the verification described above for flagged edges. If that verification cannot confirm the `@released` gate, apply the plain-edge fallback described there.
4. Take names from the lookup response only. Never hard-code or copy a repo or package name into the plan from this document, and keep consumer repo names out of any public artifact if the repo being planned is public.

When the lookup is configured (`.shipwright/contract.json` exists and both `DOWNSTREAM_CONSUMERS_*` vars are set) and returns an entry for the task's repo, any task carrying a `{ID}@released` edge on another repo takes its `branch` from that entry, whether or not a contract path is touched. Otherwise use plain branch naming, never an invented bump branch, and note it in the Dependency Map (or the `## Decision Log` under `--autonomous`).

Pairing does not replace Breaking Change Safety. A breaking contract change still needs add → migrate → remove: the paired consumer task is the migrate step, and the remove task depends on it and runs after it. Having a consumer task is not a reason to mark the contract task `Safe to deploy standalone: yes`.

### Spec-Level Carry-Through

Skip this check when the spec has neither a `Success Criteria` nor a `Priorities & Sequence` section. Otherwise, before presenting the task list, check each statement in those two sections against it:

- **Success Criteria** — each statement must be forced by at least one task's acceptance criteria. If none does, add it to the task that owns that outcome.
- **Priorities & Sequence** — each ordering or gating statement (including "enable X only after Y") must be enforced by a `dependencies` edge. If it is an action no task performs, add it to a task.
- **Not carried** — a statement deliberately left out (the repo's merge gate already enforces it, e.g. "`task ci` passes", or the approved design overrides it) is listed under a `Not carried:` heading after the Dependency Map, one line each with the reason. Under `--autonomous`, record these in the `## Decision Log` instead.

Present the task list as a first pass. The engineer reviews and iterates — they may catch implementation details, missing edge cases, or better task splits. Iterate until approved.

**Suggest phases.** Interactive runs only, for a session with no roadmap: when the breakdown has more than about 15 tasks, ask once, before the approval ask: `{count} tasks is a lot for one pass. Split into phases and plan only the first? 1 split / 2 keep as one plan`. `2`: carry on as usual, don't ask again. Never under `--autonomous`; the Configured Methodology Dispatch path skips Step 5 and is unchanged. `1`:

- Write `$DOCS_WT/planning/{session}/ROADMAP.md` in the format of `{% plugin_root %}/references/roadmap-format.md`: phases that each land safely, settled design decisions under Decisions, each phase's Scope naming the spec that covers it. Get the phase list approved.
- Keep only phase 1's tasks and design (later phases live only in the roadmap), then redo the Dependency Map and pattern criteria.
- `specs` lists only specs a kept task implements: a spec with no kept task stays unplanned, because the store rejects a listed spec no task references.
- Present phase 1's tasks for approval. Later runs take the next phase through Step 0.5a.

**Interactive presentation (CSM-2.3).** In chat, show the tasks as a short numbered list, one line per task: `{n}. {id} — {title} (deps: {ids or none})`, plus a `⚠ HITL` marker where it applies. Do **not** post the ASCII dependency graph or the summary table in chat; both are written to `PLAN.md` (Step 6a), which keeps them. Add one line: `Priority is medium unless you ask for high (per task or for the whole session).` — do not ask about priority otherwise, and never raise `low` or `high` yourself. End with the ask last: `Approve? 1 yes / 2 adjust / or name a task number (e.g. 3) to drill in`. Drilling into a task shows its description, acceptance criteria and complexity in one message, ending with the ask again.

### `--autonomous` Mode

When `--autonomous {task-id}` was passed, apply the same loose ambiguity bar from Step 4 to breakdown-level decisions (how finely to split a task, which layer a cross-cutting task belongs to, complexity/model scoring judgment calls) — skip the "iterate until approved" loop above and proceed directly to Step 5.5 once the first-pass breakdown is accepted.

- **Soft ambiguity** — the breakdown is silent, vague, or offers multiple reasonable readings on a breakdown-level decision, but a sensible default exists. Apply the default and append it to the same `## Decision Log` section started in Step 4 — do not stall or ask a clarifying question.
- **Hard contradiction** — e.g. a task can't be made to satisfy Breaking Change Safety, or its acceptance criteria can't be made testable. Do NOT fabricate an answer or silently pick a side. Stop immediately using the same escape hatch as Step 4:
  ```bash
  curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
    -d '{"status": "blocked", "blockedReason": "plan_session_autonomous_hard_contradiction: {one-line description}", "reasonCode": "plan_contradiction"}' | jq .
  ```
  Then stop the command entirely — do not proceed to Step 5.5.

---

## Step 5.5: HITL Detection

Before writing tasks to the queue, scan every task for Human-in-the-Loop requirements. Classify each task into exactly one of two buckets:

- **Type A** — no real code / acceptance-criteria diff. The "task" is actually a set of manual steps: human executes commands or clicks directly (in a cloud console, provisioning a secret, running a privileged command outside the automated pipeline). This is the classic HITL case: it cannot be completed autonomously at all. Sets `hitl: true` and injects a `## Human steps` section.
- **Neither** — no HITL characteristics at all: `hitl: false`, no special handling.

Type A detection (keyword heuristic + judgment step below) is scoped to the "no real code diff, human executes commands directly" case.

### Keyword Heuristics (Type A detection)

Flag a task as HITL if its title or description contains any of the following keywords (case-insensitive):

```
terraform, helm, kubectl, GKE, GCP, deploy (image/cluster context),
container registry, image push, certificate, Cloud SQL, kube-context,
rollout, helm upgrade, kubectl apply, PAT, personal access token,
provision secret, GitHub settings, branch protection, allow_auto_merge,
{% include config-root %}/
```

### Judgment Step (Type A detection)

Even without a keyword match, flag the task Type A HITL if it fundamentally requires:
- A human to act in a web UI (e.g., GCP Console, GitHub Settings, DNS registrar, cloud provider dashboard)
- Provisioning or rotating a credential, secret, or API key
- Approving a privileged workflow that requires human authorization
- Any action that cannot be expressed as a CLI command the agent can run
- Reading live production data to verify something (a backfill/attribution mapping, a data shape assumption) in a repo where the dev-task agent's normal execution environment cannot reach production databases directly — check the repo's `{% context_file %}` for a rule to this effect. The keyword scan above won't catch this on its own since the trigger words (`kubectl`, `Cloud SQL`, etc.) typically show up only in acceptance criteria, not the task title/description — apply this judgment check explicitly for any backfill/migration task.
- Creating or modifying a file under `{% include config-root %}/**` in the target repo — this is a distinct case from the others above: it is not blocked by any tool-permission configuration Shipwright controls, it is {% include config-root-blocked-by %}. No amount of granted tool access changes this — flag it Type A HITL whenever the description, acceptance criteria, or identified file scope names a `{% include config-root %}/**` path (e.g. {% include config-root-example-paths %}).

**CI workflow secret scan**: if a task adds or modifies a CI workflow file, extract every `${{ secrets.* }}` reference in the changed file and check whether each secret name already appears in other workflow files in the repo. Any secret that is net-new — not referenced anywhere else — requires a human to provision it. Flag the task Type A HITL and list the new secret names in the `## Human steps` section.

Apply judgment: if the task description implies "someone must click approve in the console" or "create a secret in 1Password," it's Type A HITL regardless of the keywords present.

### How to Flag a Matched Task

For each task that matches the Type A keyword heuristic or judgment step:

1. **Set `hitl: true`** in its task JSON (see Step 6 templates)
2. **Inject a `## Human steps` section** into its description naming:
   - What access is required (e.g., "Requires: GCP Console IAM editor role")
   - Suggested command or action (e.g., `gcloud secrets versions add my-secret --data-file=- <<< "value"`)
   - Any pre-requisite setup (e.g., "Must have kube-context set to production cluster")
3. **Mark the task `⚠ HITL`** in the task table (HITL column)

The `## Human steps` section replaces what dev-task would otherwise try to autonomously execute, since there's no code to write.

Non-matching (Neither) tasks are unaffected — do not add a `## Human steps` section, and do not set `hitl: true` on them.

**Example Type A HITL description injection:**
```
{original description}

## Human steps
Requires: GCP Console access (Cloud SQL Admin role)
Action: Set the database password via Cloud SQL Studio or:
  gcloud sql users set-password app --instance=prod-db --password=<value>
Pre-requisite: Ensure kube-context is pointed at the production cluster before running migrations.
```

**Example Type A HITL description injection (`{% include config-root %}/**` case):**
```
{original description}

## Human steps
Requires: direct repo write access outside the agent's own tooling.
Reason: {% include config-root-guard-reason %} — this is not a Shipwright permission setting.
Action: a human applies the change to {% include config-root-example-file %} directly and pushes it to the branch.
```

After scanning, list any flagged tasks:
```
HITL tasks detected: {count}
{STEM}-X.Y — {title} — flagged by: {keyword match / judgment} (Type A)
```

If no tasks are flagged, print:
```
HITL scan: no tasks require human steps
```

---

## Configured Methodology Dispatch (PSM-1.2)

**Skip this entire section when `PLAN_SESSION_SUBAGENT_TYPE` is empty** — the built-in Steps 2
through 5.5 already produced the breakdown; proceed straight to Step 6. Everything below runs
only when Step 1 resolved `PLAN_SESSION_SUBAGENT_TYPE` to a non-empty value, in which case
Steps 2 through 5.5 were skipped and this section produces the breakdown in their place.

### Inputs

Assemble exactly the inputs `plugins/shipwright/references/methodology-contracts/plan-session.md`
specifies — no more, no less:

- **`specs`** — the session's unplanned specs from Step 0.2, each `{number, path, content}`
  (`content` verbatim as loaded in Step 1; a legacy `PRODUCT-SPEC.md` is number 1). Required —
  never omitted. When Step 0 found no spec and the human answered **"What are we building?"**
  (a path that never runs under `--autonomous`), pass one entry carrying the description
  collected in that exchange — the configured methodology is never dispatched with `specs`
  empty. The single `specContent` input no longer exists.
- **`homeRepo`** — the home repo `{home}` from Step 0.2.
- **`repos`** — the target repos from Step 0.2: the union of the specs' repos and `--repos`,
  always including `homeRepo`.
- **`session`** — the session slug from the arguments.
- **`existingSessionTaskIds`** — the task ids returned by Step 1.3's dedup scan; omit when empty.
- **`openCrossSessionTasks`** — the `{id, title, status, session}` entries from Step 1.4's
  cross-session scan; omit entirely when none exist.
- **`testLayerDefs`** — normally loaded at the top of the (now-skipped) Step 2, so load it here
  the same way: if `docs/test-readiness/test-system.md` exists in the repo worktree, read it and
  pass its layer definitions; omit the field when the file is absent (a compliant subagent then
  falls back to the four built-in defaults itself).
- **`principles`** — normally loaded at the top of the (now-skipped) Step 5, so load it here the
  same way: resolve the principles as in Step 5 (`.shipwright/principles.yml` merged over the default, then the deprecated `{% config_dir %}/principles.md`, then `plugins/shipwright/references/principles.yml`) and pass the resolved text.
- **`autonomous`** — `{taskId: "{task-id}"}` when this command was invoked with
  `--autonomous {task-id}`; omit the field entirely otherwise.

### Dispatch

Dispatch via the {% include agent-tool %} with `{% include subagent-type %}: PLAN_SESSION_SUBAGENT_TYPE` and
{% include foreground-flag %}, passing a single prompt block that:

1. Points the subagent at `plugins/shipwright/references/methodology-contracts/plan-session.md`
   as the contract it must satisfy.
2. Supplies every input above, labelled with its contract field name.
3. States that the response must be exactly the contract's output JSON object — `tasks`,
   `planMarkdown`, `decisionLog`, `hardContradiction` — and nothing else.

Parse the response as that JSON object before doing anything with it.

#### Malformed or Failed Response

If the subagent returns malformed JSON, retry once with a reminder of the output schema. Treat
an outright failure of the dispatch itself (the {% include agent-tool %} errors, or
`PLAN_SESSION_SUBAGENT_TYPE` names an invalid/nonexistent `{% include subagent-type %}` from a misconfigured
override) identically to a malformed response for this retry — the retry re-dispatches the exact
same `PLAN_SESSION_SUBAGENT_TYPE`.

If the retry still fails, **abandon the session — there is no built-in fallback to dispatch.**
The built-in decomposition is not itself a dispatchable subagent (see Step 1's resolution
subsection), so there is nothing to hand off to; do not attempt to run Steps 2 through 5.5
inline as a substitute for the configured methodology, and do not re-dispatch a third time.

- **Under `--autonomous {task-id}`** — block the originating task with its `reasonCode` and stop before Step 6:
  ```bash
  curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
    -d '{"status": "blocked", "blockedReason": "plan_session_methodology_dispatch_failed: {{% include subagent-type %}} failed after retry", "reasonCode": "methodology_failed"}' | jq .
  ```
  Print `⚠ Task {task-id} blocked — configured plan-session methodology {{% include subagent-type %}} failed after retry (plan_session_methodology_dispatch_failed).` and stop.
- **Interactive** — print a clear abort message naming the failed `{{% include subagent-type %}}` and stop.
  No tasks are written; nothing is POSTed.

#### Hard Contradiction

If the parsed `hardContradiction` is non-null, the subagent hit a contradiction no default can
resolve. `tasks[]`/`planMarkdown` are empty or omitted in that case — do not salvage them.

- **Under `--autonomous {task-id}`** — mirror the Step 4/5 escape hatch exactly, using the
  returned text verbatim as the reason detail, and stop before Step 6:
  ```bash
  curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
    -d '{"status": "blocked", "blockedReason": "plan_session_autonomous_hard_contradiction: {one-line description}", "reasonCode": "plan_contradiction"}' | jq .
  ```
- **Interactive** — the contract states `hardContradiction` is always `null` outside
  `--autonomous`, so a non-null value here is the configured subagent violating its own
  contract. There is no human-iteration loop to hand it to (the built-in Step 4/5 interactive
  loop lives in the steps this dispatch replaced) and no `{task-id}` to PATCH. Print a clear
  error naming `{{% include subagent-type %}}` and the returned text, and stop before Step 6.

#### Schema Validation

Before ever reaching Step 6b's bulk POST, validate the returned response. This gate runs
**before Step 6**, client-side — the point is to catch malformed output here rather than let it
become an opaque Prisma error (or a task that hard-blocks one step downstream in `dev-task`)
after it has been written.

The gate has two parts: two **top-level** checks over the response object itself, then a list of
**per-task** checks over every entry in `tasks[]`. Keep the distinction in mind when reporting a
failure — a top-level failure is not attributable to any task id.

**Top-level — check the response object (not per-task):**

1. **`planMarkdown`** is present and a non-empty string. It is a required contract output that
   Step 6a writes to `planning/{session}/PLAN.md` verbatim, and nothing downstream re-derives it
   from `tasks[]`. A response carrying a perfectly valid `tasks[]` and an empty or missing
   `planMarkdown` clears every per-task check below, so without this check an `--autonomous` run
   — which has no human to notice — would write an empty `PLAN.md` and then point every queued
   task's `source` link at it.
2. **`tasks`** is present, an array, and **non-empty**. The contract describes `tasks[]` as
   "zero or more task objects"; this gate deliberately overrides that operationally and treats
   zero tasks as invalid output for a planning run, because an empty array is indistinguishable
   from success everywhere downstream. Every per-task check below passes vacuously over `[]`,
   and nothing server-side rejects it either: `/tasks/bulk`'s handler only requires a JSON
   array, and `TaskService.bulk()` gates on the upper `MAX_BULK_TASKS` cap only — an empty batch
   opens a transaction, creates nothing, and returns `200 {inserted: 0}`. Step 6b would read
   that as a successful POST, `closes` would then mark the originating PRD task `done`,
   and Step 6c would open a plan PR — so under `--autonomous`, where there is no human to notice
   zero work got queued, a decomposition that silently produced nothing would close out its own
   PRD task as complete. A methodology that genuinely has nothing to decompose must say so via
   `hardContradiction`, which has its own handled path above.

**Per-task — for each entry in `tasks[]`, check all of:**

1. **`id`** matches `{STEM}-{N}.{M}` — the stem is the session slug, or, when adding to a session whose ids use a legacy 2-3 letter uppercase prefix, that existing prefix; then `-{N}.{M}`.
2. **`branch`** is present and a non-empty string. `dev-task` hard-blocks any task with no
   branch, so a branchless task is never executable.
3. Every entry in **`dependencies`** resolves to a real task id — one of: another `id` in
   this batch's own `tasks[]`, an id in `existingSessionTaskIds`, or an id in
   `openCrossSessionTasks`. An unresolvable dependency id can never become ready.
4. **`repo`** is one of the `repos` entries passed in as an input, exactly. A task whose `repo`
   is in that list is accepted; a value outside that list is rejected. The contract specifies
   this field as one of the `repos` passed in — a value contract, not just key-presence, so
   key-presence alone is not enough here. The bulk endpoint's own check is weaker in both
   directions: it requires only that the key exist, and `validateRepo` returns early on a
   literal `null`, so a task returned with `"repo": null` is written through and then
   undispatchable — `dev-task` derives its repo path and worktree path from `task.repo`, the
   same reason check 2 insists on `branch`. In the other direction a wrong or hallucinated
   `org/repo` passes format validation but fails `validateRepo`'s scope check, 400ing the
   entire batch *after* Step 6a has already written `PLAN.md`, with no recovery path defined —
   exactly the failure mode check 8 exists to prevent for colliding ids. Check 11 already
   holds `session` to this stricter value-equality standard; `repo` gets the same treatment.
5. **`title`** is a non-empty string.
6. **`status`** is exactly `"pending"`.
7. **`acceptanceCriteria`** is an array.
8. **`id` collides with nothing that already exists.** No returned `id` may match an entry in
   `existingSessionTaskIds` or an `id` in `openCrossSessionTasks`, and no two tasks in this
   batch may share an `id`. `/tasks/bulk` is create-only: a colliding id raises Prisma `P2002`,
   which the endpoint turns into a `409 Conflict` that rolls the entire batch back server-side.
   That 409 lands *after* Step 6a has already written `PLAN.md`, and this command defines no
   recovery path for it — so the collision has to be caught here, not discovered from the POST.
9. **`model`** is exactly one of `haiku` | `sonnet` | `opus`. The task store stores this column
   as a free-form string and does not enum-check it, so a wrong or invented tier is accepted
   silently and then dispatches the task at the wrong model.
10. **`layer`** is exactly one of `API` | `Frontend` | `Database` | `Shared` | `Background` |
    `CLI` — likewise an unvalidated free-form string server-side.
11. **`session`** equals the `session` slug passed in as an input. A task written with a
    different (or missing) `session` silently drops out of the session rollup, the admin
    Sessions view, and the session alert sweeper, even though the POST itself succeeds.
12. **`hitl`** is present and a boolean, and every task with `hitl: true` also carries a
    `## Human steps` section in its `description`. The task store column is a nullable boolean
    it never cross-checks against the description, and `task-store/src/ready.ts` excludes a task
    from the autonomous-ready set only on `task.hitl === true` — so a Type-A task returned with
    `hitl` omitted or wrongly `false` is silently queued as autonomous work for `dev-task`, and
    one returned `true` with no `## Human steps` section reaches `{% cmd shipwright:hitl %}` with no
    instructions to execute. Step 6b writes this flag through exactly as received on this path
    and does not re-run Step 5.5's detection over a dispatched breakdown, so this check is the
    only place it is caught.

13. **`specNumber`** matches the `number` of an entry in the `specs` input. Step 6b resolves
    `specDocumentId` from it, so an unmatched number would leave the task unlinked.

14. **`priority`**, when present, is exactly one of `low` | `medium` | `high`. The task store keeps
    this column as a free-form string, so an invented value is accepted silently and then sorts
    as `medium` in the queue. A task that omits `priority` is written as `medium`; the caller
    stamps `medium` on it before Step 6b.

Per-task checks 8 through 12 exist because the bulk endpoint cannot catch them for you: 8 fails
server-side only as an opaque 409 after the plan is already on disk, and 9-12 never fail
server-side at all — they are contract-constrained values the task store accepts as plain
strings (or, for `hitl`, as a nullable boolean). Check 4's value half is the same story from
both sides — a `null` `repo` is accepted silently, and a wrong one 400s the batch only after
`PLAN.md` is on disk. Neither top-level check has a server-side counterpart at all:
`planMarkdown` is never POSTed anywhere, it is only written to disk by Step 6a, and an empty
`tasks[]` is a clean `200` from `/tasks/bulk` rather than any kind of error.

**Any failing check — top-level or per-task — rejects the WHOLE batch, all-or-nothing.**
`/tasks/bulk` is itself a single transaction (any row failure rolls back the entire batch), so a
partial POST is never the right recovery, and a bad `planMarkdown` or an empty `tasks[]`
invalidates the response as a whole even when every task in it is clean (for an empty `tasks[]`,
vacuously so). Do not POST anything and do not write `PLAN.md`. Print one line per failure —
the task id and which check(s) it failed, or `planMarkdown` / `tasks` for the top-level checks:

```
⚠ Configured methodology {{% include subagent-type %}} returned schema-invalid output — nothing written.
planMarkdown — failed: {check}
tasks — failed: {check}
{TASK-ID} — failed: {check(s)}
...
```

- **Under `--autonomous {task-id}`** — block the originating task with its `reasonCode` and stop:
  ```bash
  curl -sf -X PATCH -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
    -H "Content-Type: application/json" \
    "$SHIPWRIGHT_TASK_STORE_URL/tasks/{task-id}" \
    -d '{"status": "blocked", "blockedReason": "plan_session_methodology_schema_invalid: {summary}", "reasonCode": "methodology_failed"}' | jq .
  ```
- **Interactive** — print the error above and stop.

Either way, **never proceed to Step 6 on validation failure.**

#### Pattern Rules

The dispatched breakdown skipped Steps 2 through 5.5, so this command applies the repo patterns itself; the methodology contract's inputs and output shape are unchanged. After Schema Validation passes, and before the Interactive Approval presentation or Step 6:

1. Load and filter the patterns as in Step 2's Repo Patterns, using the files the returned `tasks[]` touch (their descriptions and acceptance criteria, plus `planMarkdown`). Its never-block notes apply.
2. Append Step 5's pattern rule criteria to each matching task's `acceptanceCriteria`.
3. For a task that needs an exemption (Step 4, Pattern exemptions): interactively, raise it as its own decision before the approval ask. Under `--autonomous`, the rule criterion stands (conform); if the task cannot conform, add the pattern id, file and reason to `planMarkdown`'s existing `## Decision Log` section (create it only if absent). An approved or logged exemption adds the exemption criterion to that task.

Run this again on every new response, including each re-dispatch for feedback.

#### Interactive Approval

The built-in path's two approval gates — Step 4's "do not move to task breakdown until the
design is approved" and Step 5's "iterate until approved" — both live inside the steps this
dispatch replaced, and Step 6 still opens on an approved breakdown. Nothing in the dispatch
itself satisfies that precondition, so the gate is re-established here rather than skipped.

- **Under `--autonomous {task-id}`** — there is no approval gate, exactly as on the built-in
  path: Step 4's and Step 5's `--autonomous` subsections already replace iterate-until-approved
  with accept-first-pass. Treat the validated breakdown as approved and proceed to Step 6.
- **Interactive** — **do not proceed to Step 6 on the first response.** Present the returned
  breakdown to the human first, staged per the Chat Message Rules — a 3-line design summary,
  then the numbered task list (id, title, deps; HITL-flagged tasks marked), not the task table
  or Dependency Map, which stay in `planMarkdown` — then ask for approval explicitly, ask last. A subagent
  dispatched with {% include foreground-flag %} has no channel back to the user, so it cannot run
  the contract's interactive "keeps iterating with the human" loop itself; this command owns
  that loop on its behalf. On feedback, re-dispatch the same `PLAN_SESSION_SUBAGENT_TYPE` with
  the identical inputs plus the human's feedback appended to the prompt, re-run Schema
  Validation on the new response, and present it again. Repeat until approved. A re-dispatch
  for feedback is not a retry of a failed dispatch and does not consume the Malformed or Failed
  Response retry budget. Nothing is written to disk and nothing is POSTed until the human
  approves.

Once the breakdown has validated and — interactively — been approved, proceed to Step 6 exactly
as the built-in path would. Step 6 consumes this section's `tasks[]` as the task list and its
`planMarkdown` as the plan file's contents, written through verbatim. `decisionLog[]` needs no
separate handling in Step 6: per the contract its bullets are already embedded inside
`planMarkdown`'s `## Decision Log` section, so writing `planMarkdown` verbatim already carries
the decision log — do not append a second Decision Log section to the plan from the array.
Everything in `planMarkdown` is written as returned, except the bullets Pattern Rules added
inside that section.

---

## Step 6: Write to Queue

Once the task breakdown is approved, write the plan to disk and post tasks to the task store.
Step 6 is path-agnostic: it runs identically whether the breakdown came from the built-in
Steps 2 through 5.5 or from the Configured Methodology Dispatch section above — either way it
receives the same task list, plan markdown, and decision log, and either way the breakdown
reaching this step is already approved (by Step 4/5's iterate-until-approved loop, by the
dispatch section's Interactive Approval subsection, or by `--autonomous`
accept-first-pass). Where a sub-step below names Steps 4-5 or Step 5.5, read it as "whichever
path produced this breakdown" — on the dispatch path the equivalent content arrives on the
returned `planMarkdown` and `tasks[]` instead, and Step 6 writes it through rather than
re-deriving it.

### Bundle Model Inheritance (Pre-Write)

Before constructing any JSON, apply bundle inheritance to the full task list:

1. Group planned tasks by `branch`.
2. For each group with more than one task (a bundle), find the highest model tier present: `opus` > `sonnet` > `haiku`.
3. Set every task in that bundle to the highest tier before writing.

A task on its own branch is unaffected. This ensures a `haiku`-scored task bundled with a `sonnet`-scored task is written as `model: "sonnet"`.

---

**Step 6a — Save the plan to disk:**

Write the full plan markdown — session name, technical design, task table, Dependency Map, Breaking Change Safety notes, and (under `--autonomous`) the `## Decision Log` — **verbatim** to `$DOCS_WT/planning/{session}/PLAN.md` (the Step 0.4a docs worktree). Create the directory if it doesn't exist.

**Append-only passes.** A session keeps exactly one `PLAN.md`. The first pass (`PASS_NUMBER` = 1, no existing plan) writes the plan exactly as above. Every later pass starts from the existing `$DOCS_WT/planning/{session}/PLAN.md` read in Step 1.6, keeps that content **unchanged** (the docs worktree is the only copy; Step 6c stages it from there), and appends one new section headed `## Pass {PASS_NUMBER} — {YYYY-MM-DD} — specs {spec numbers planned}` containing this pass's design, task table, Dependency Map, Breaking Change Safety notes and Decision Log. A later pass **never rewrites, reorders, reformats or deletes** an earlier section — not to fix a typo, not to mark tasks done. A legacy `PLAN.md` (no pass headings) is plan 1 and stays as it is above the first appended section.

Source-neutral, and verbatim either way: on the built-in path this markdown is what Steps 4–5 produced; on the Configured Methodology Dispatch path it is the returned `planMarkdown`, which the PSM-1.1 contract requires the caller to write through unchanged (except the bullets Pattern Rules added to its `## Decision Log`). **Do not re-synthesize the plan from the task list** — a re-synthesized plan silently drops the design rationale, the Breaking Change Safety notes, and the embedded Decision Log that the `source` link on every queued task points at.

This mirrors the PRD pattern (`planning/{session}/PRODUCT-SPEC.md`) and keeps the plan co-located with the spec that produced it.

**Link to the plan visualization (additive — never blocks the plan).** The
`PLAN.md` write above is complete and unchanged; this step only surfaces a
shareable link to the session view for what was just written. Skip cleanly
when the admin app base URL is not configured.

```bash
if [ -z "$SHIPWRIGHT_ADMIN_APP_BASE_URL" ]; then
  PLAN_VIZ_URL=""  # no admin app configured: nothing to link, print nothing
else
  PLAN_VIZ_URL="${SHIPWRIGHT_ADMIN_APP_BASE_URL%/}/admin/sessions/{session}"
fi
```

When `SHIPWRIGHT_ADMIN_APP_BASE_URL` is set, surface the constructed URL in the
Step 6 `QUEUED` confirmation as `Plan viz: {url}`. If no URL was produced, omit that line and proceed — the plan and its tasks are already
written and the command must never block on visualization.

When (and only when) a URL was produced, also emit `[plan:{url}]` on its own
line — the agent strips this marker and posts a "View plan" link to the bound
Slack channel/thread. Omit it if the step was skipped.

**Step 6b — Write the plan, tasks and close-out in one call:**

Write the tasks to `/tmp/new-tasks-{session}.json`. Set `source` to `"planning/{session}/PLAN.md"` on every task — this links each task back to the plan on disk. `repo` is the full `org/repo` of the task's target repo, one of the session's target repos. `specNumber` is the number of the spec the task implements (the store resolves it to `specDocumentId`). Do not send `owner`, `planDocumentId`, `originKind` or `originRef`: the store stamps the session's owner and the plan document provenance (`originKind: "document"`, `originRef` = the plan document id) on every task.

```json
[
  {
    "id": "{STEM}-{N}.{M}",
    "source": "planning/{session}/PLAN.md",
    "session": "{session}",
    "repo": "{target-repo}",
    "specNumber": {N},
    "title": "feat: verb-first summary",
    "description": "...",
    "acceptanceCriteria": ["...", "..."],
    "layer": "API | Frontend | Database | Shared | Background | CLI",
    "branch": "feat/...",
    "dependencies": [],
    "status": "pending",
    "hitl": false,
    "pr": null,
    "hours": 2,
    "complexity": {complexity},
    "model": "{model}",
    "priority": "{priority}"
  }
]
```

`priority` is `medium` unless the human explicitly asked for `high` (per task or session-wide) — see Step 5.

Set `"hitl": true` (and include the `## Human steps` section in `description`) for every Type A HITL task in the breakdown, whichever path produced it — flagged by Step 5.5 on the built-in path, or already carried as `hitl: true` plus an injected `## Human steps` section on the returned `tasks[]` on the Configured Methodology Dispatch path. Step 6b writes the flag through as received on that path; it does not re-run Step 5.5's detection over a dispatched breakdown. That write-through is safe because the dispatch section's Schema Validation gate (check 12) already rejected any returned task whose `hitl` is missing or non-boolean, or whose `hitl: true` came without a `## Human steps` section — nothing unvalidated reaches this step.

`POST /sessions/{session}/plan` is a single transaction and the only write: it ensures the session row, registers the plan document, creates the tasks, marks the listed specs planned, closes the `closes` task and — when `holder` is sent — releases the planning lock. The session's repos derive from its tasks and documents. Build the body with `jq`:

- `plan`: `{"repo": "{home}", "path": "planning/{session}/PLAN.md", "repos": [{target repos}]}`, plus `"owner"` only for a **new** session (Step 0.4).
- stamp: `STAMP_JSON` below, from `bun run "{% plugin_root %}/scripts/stamp.ts"` (add `--autonomous` under `--autonomous`), merged into `plan` as `pluginVersion`, `model` and `ranBy`. If the script fails, send the plan without it.
- `tasks`: the file above. `specs`: the array of spec numbers this pass plans.
- `holder`: `PLAN_LOCK_HOLDER` from Step 0.5 (omit when no lock was acquired).
- `closes`: `{"taskId": "{task-id}"}` — the `--autonomous` task id, else the `--initiative` id (omit when neither was passed). The store closes an open `initiative`/`idea`/`prd` task (`done`, `source` = the plan path, `planDocumentId` linked), only links an already-closed one, and leaves anything else alone. There is no separate close-out call.

```bash
STAMP_JSON=$(bun run "{% plugin_root %}/scripts/stamp.ts" 2>/dev/null || echo '{}')   # add --autonomous under --autonomous
jq -n --argjson stamp "$STAMP_JSON" --slurpfile tasks /tmp/new-tasks-{session}.json \
  --arg home "{home}" --arg path "planning/{session}/PLAN.md" --arg owner "{owner}" \
  --arg holder "{PLAN_LOCK_HOLDER}" --arg closes "{task-id}" \
  --argjson repos '["{target-repo}"]' --argjson specs '[{spec numbers}]' \
  '{plan: ({repo: $home, path: $path, repos: $repos} + $stamp + (if $owner == "" then {} else {owner: $owner} end)),
    tasks: $tasks[0], specs: $specs}
   + (if $holder == "" then {} else {holder: $holder} end)
   + (if $closes == "" then {} else {closes: {taskId: $closes}} end)' > /tmp/plan-body-{session}.json
curl -sf -X POST \
  -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  -H "Content-Type: application/json" \
  "$SHIPWRIGHT_TASK_STORE_URL/sessions/{session}/plan{account-query}" \
  --data-binary @/tmp/plan-body-{session}.json | jq .
```

The response is `{"planDocumentId": "...", "inserted": N}`; keep `planDocumentId` as `PLAN_DOC_ID`. The write is all-or-nothing: a `409` (the planning lock is held by someone else, or a task id is already taken), a `400` (an invalid task, or a listed spec no task references), a `403` (a repo outside the token's scope, or an agent without access to the session) or a `502` leaves the store untouched. On any of them print the response body and stop; do not run Step 6c. A `422` or `503` with `accountIds` (an admin token whose repos do not name one account, e.g. a plan spanning repos of different accounts) also writes nothing: choose the account as in Step 0.1a and resend with `{account-query}`. The lock simply expires. Re-sending the same plan is a `409` for task ids that now exist, so a retry after a success is not needed.

**Under `--autonomous`, after a successful plan POST:** re-send the Step 1 spec registration (`POST $SHIPWRIGHT_TASK_STORE_URL/documents{account-query}`, same `session`, `kind`, `number`, `repo` and `path`) with `"originTaskId": "{task-id}"` added. Registration is idempotent on that key and the task is already closed by `closes`, so this only links `specDocumentId`; the task is never closed before the plan exists. A failure prints a warning and continues (only the spec link is missing); it never blocks Step 6c.

**Roadmap status, after a successful plan POST:** when the session has a roadmap (found in Step 0.5a or written in Step 5), set Status to `planned` for each phase this pass planned and update the Date in `$DOCS_WT/planning/{session}/ROADMAP.md`, before Step 6c. A failed POST leaves status unchanged.

**Step 6c — Persist the docs to the repo (additive — never blocks the plan):**

Every task's `source` points at `planning/{session}/PLAN.md`, but that file only exists on the docs branch — and a later pass may run on another machine. Open (or update) the docs PR with the shared script and let it record the PR URL on the documents. Run it once Step 6b succeeded; it never fails the command:

```bash
bun "{% plugin_root %}/scripts/open-docs-pr.ts" --session "{session}" \
  --worktree "$DOCS_WT" \
  --title "docs(planning): add {session} plan" \
  --body "Plan for session \`{session}\` — the \`source\` of every task in this session." \
  --doc "plan:1:$PLAN_DOC_ID" --doc "spec:{N}:{spec doc id}"   # one --doc per spec this pass planned
```

The script stages in the docs worktree passed as `--worktree` (see `open-docs-pr.ts`) — the session's `PLAN.md`, `PRODUCT-SPEC.md`, `ROADMAP.md` and `SPEC-*.md`, stages them with plain `git add` of the specific files (never `-A`), runs the secret-pattern scrub, reuses the open `docs/plan-{session}` PR or opens `docs/plan-{session}` / `docs/plan-{session}-{n}`, labels it `shipwright`, PATCHes `prUrl` on every `--doc` (also when it reused an open PR) and prints the PR URL (empty when none). A repo's own stricter hygiene (banned-string scan, {% context_file %} rules) still applies before you run it. Warnings go to stderr; on any failure print `⚠ Plan PR not opened — {reason}` and continue. Spec document ids come from the Step 0.1 read (or the id returned when Step 0.5a registered a phase spec or Step 1 registered an autonomous spec).

When a PR URL was printed, surface it in the confirmation as `Plan PR: {url}`; otherwise omit that line.

---

Confirm with a condensed block — 3-4 lines plus links (Chat Message Rules). Do not list every task; the full list lives in `PLAN.md` and the task store:

```
QUEUED — {session}: {count} tasks ({N} ready, {M} blocked)
Ready first: {ids of tasks with no deps}
{if SHIPWRIGHT_AGENT_ID is set:} The execution cron will pick up ready tasks automatically.
{if SHIPWRIGHT_AGENT_ID is unset:} Run {% cmd shipwright:dev-task %} {first ready task id} to start.
Plan: planning/{session}/PLAN.md
Plan viz: {url}   ← omit this line if the render step was skipped
Plan PR: {url}    ← omit this line if Step 6c opened no PR
Roadmap: phase {N} planned, next: {name}   ← roadmap sessions only
```
