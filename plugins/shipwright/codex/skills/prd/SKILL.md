---
name: prd
description: Interactive PRD session — asks qualifying questions, researches context, and produces the session's next numbered spec (SPEC-NNNN.md; a legacy PRODUCT-SPEC.md is spec 1) ready for /plan-session, or a high-level ROADMAP.md when you choose roadmap first
---

# PRD: {session}

Run an interactive requirements session for `planning/{session}/`. Ask qualifying questions one at a time to fully understand what you're building, then produce a structured numbered spec (`SPEC-{NNNN}.md`, or the legacy `PRODUCT-SPEC.md` as spec 1) that `/plan-session` can consume directly. For work too big for one spec, the user can choose a roadmap first (see **Full Spec or Roadmap First**).

**Form:** `$shipwright:prd {session} [--repos a,b] [--owner email] [--initiative id]`

**Argument parsing:** `the arguments the user gave` is the session token, optionally followed by `--repos a,b`, `--owner email` and `--initiative {task-id}`. **`{session}` is defined once, as the first whitespace-separated token of `the arguments the user gave`** — it is the only part of `the arguments the user gave` used as a slug (folder, branch, URL, titles, script and API calls); the remaining tokens are flags and never part of a path. **`--repos a,b`** (optional) lists the `org/repo` values the spec covers; the home repo is always included. **`--owner email`** (optional) overrides the owner (see step 2c). **`--initiative {task-id}`** (optional) is the id of an `initiative` or `idea` task in the task store that this PRD fulfils; it is sent as `originTaskId` in step 4a, which closes it and links the spec.

**Session slug.** For a **new** session (the session read in step 2c returns 404), validate `{session}` against `^[a-z][a-z0-9-]{0,63}$` before anything is written. An invalid slug is never truncated or rewritten: stop, write nothing, and ask for a different name (`⚠ Session slug '{session}' must match ^[a-z][a-z0-9-]{0,63}$ (lowercase, starts with a letter, at most 64 characters). Choose a different name and re-run.`). Existing sessions are grandfathered and skip this check.

Throughout this command, `{SPEC_FILE}` is the spec file chosen in step 2c (`SPEC-{NNNN}.md` or the legacy `PRODUCT-SPEC.md`) and `{SPEC_PATH}` is `planning/{session}/{SPEC_FILE}`, a repo-relative path. Every read and write of it is at `$DOCS_WT/{SPEC_PATH}`, inside the docs worktree from step 2b2 — never the current checkout.

Follow all phases in order. Proceed automatically between phases. The only pauses are to receive user answers to questions.

## Chat Message Rules (CSM-2.2)

This session often runs in a chat surface (Slack, a phone). Every message you send that needs a reply follows these rules; the spec file and the docs PR keep full detail, so nothing is lost by being brief in chat:

- **Ask last.** The ask is the final line of the message, never buried mid-message. Where the answer is a choice, number the options: `Look right? 1 yes / 2 adjust`.
- **Max 3 bullets.** A headline plus at most 3 bullets plus links; the one exception is a Phase 3 section-review summary, which may use 3-5. Point to the spec file or PR for the rest instead of pasting it.
- **Fits one phone screen** — about 8-10 lines. Cut before you wrap.
- **One question per message** (see Phase 1) — still true.

## Phase 0: Project Context Setup

1. **Create the planning folder** if it doesn't exist: `planning/{session}/`

### Resolve the configured prd subagent (PRM-1.2)

Runs once here, immediately after the planning folder is created and before toolchain
detection below. Fetches the agent's configured phase-methodology override for the prd phase
(PMC-1.1) off the same `GET /agents/{id}/config` endpoint `review.md`'s Step 4, `patch.md`'s
Step 1, and `plan-session.md`'s Step 1 already use — same endpoint, same auth header, just a
different field. Best-effort and fail-soft: any failure here is never a hard stop.

```bash
PRD_SUBAGENT_TYPE=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY" \
  "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq -r '.phaseMethodology.prd // empty')
```

**Fail-soft to the built-in path, not fail-open to an unvalidated dispatch.** When
`.phaseMethodology.prd` is absent or `null` (the jq `// empty` default), or the curl fails
outright, `PRD_SUBAGENT_TYPE` is empty and **step 2 below through Phase 4 run unchanged,
exactly as they do today** — same toolchain detection, same discovery questions, same
research, same drafting. An empty value never means "dispatch something else"; it means "run
the built-in interactive session."

**There is no built-in `agent-type` fallback name here.** Unlike `review.md`, whose
built-in default (`shipwright:code-reviewer`) is itself a dispatchable subagent, prd's
built-in process (toolchain detection, discovery questions, research, drafting) is
not itself a dispatchable subagent — it's the main thread's own inline conversation with the
human. So the empty value is the built-in path, not a name to dispatch.

**When `PRD_SUBAGENT_TYPE` is non-empty**, still run step 2b below (repo detection), step 2b2 (docs worktree)
and step 2c (session read, spec number, repos and owner — the dispatch needs `{SPEC_PATH}` regardless of which
path produces the spec), then skip the
rest of step 2, step 3, step 4, and Phases 1 through 4 entirely, and jump straight to the
**Configured Methodology Dispatch (PRM-1.2)** section that follows Phase 4. Continue to Phase
5 from there once that section completes.

2. **Detect toolchain** by scanning the project root in this order:
   - `package.json` + lockfile → Node.js (identify package manager from lockfile)
   - `Cargo.toml` → Rust
   - `go.mod` → Go
   - `pom.xml` → Java/Maven (use `./mvnw` wrapper if present, else `mvn`)
   - `build.gradle` / `build.gradle.kts` → Java/Gradle (use `./gradlew` wrapper if present, else `gradle`)
   - `pyproject.toml` / `requirements.txt` → Python
   - `Gemfile` → Ruby
   - `Makefile` → Generic Make

2b. **Detect repo name** from git metadata (the full `org/repo` value is what gets handed off to `/plan-session` and written to every task in the task store):
   - `git remote get-url origin` → parse the `owner/repo` segment, strip any trailing `.git`. Use the full `owner/repo` value as `{repo}` — do not strip to the bare repo name.
   - Fallback if no remote: `basename $(git rev-parse --show-toplevel)`
   - Last resort if not in a git repo: `basename $(pwd)` and print a warning.

   Include `Detected repo: {repo}` (full `owner/repo` value) in the Phase 0 summary so the user can catch a misdetection before investing time in the session.

2b2. **Docs worktree.** Before step 2c reads anything, create or resume the session's docs worktree. Every planning read (spec files, `PLAN.md`) and the Phase 4 spec write go through it — never the current checkout — and it is the `--worktree` the step 4b script receives. Same conventions as `review` / `dev-task` ([worktree-recovery.md](../../references/dev-task/worktree-recovery.md)); `{home-repo}` is this checkout's root (`git rev-parse --show-toplevel`) and `{repo-slug}` the last segment of `{repo}`, lowercased:

```bash
DOCS_WT="${SHIPWRIGHT_WORKTREE_DIR:-$HOME/worktrees}/{repo-slug}-docs-plan-{session}"
DOCS_BRANCH="docs/plan-{session}"
git -C "{home-repo}" fetch origin
if [ -d "$DOCS_WT" ]; then
  CUR=$(git -C "$DOCS_WT" rev-parse --abbrev-ref HEAD 2>/dev/null)
  if [ "$CUR" != "$DOCS_BRANCH" ]; then
    echo "⚠ $DOCS_WT is on '$CUR', not $DOCS_BRANCH. Stopping — move or remove it yourself and re-run."; exit 1
  fi
  # resume: keep its files; fast-forward only when clean
  [ -z "$(git -C "$DOCS_WT" status --porcelain)" ] && git -C "$DOCS_WT" merge --ff-only "origin/$DOCS_BRANCH" 2>/dev/null
elif git -C "{home-repo}" ls-remote --exit-code --heads origin "$DOCS_BRANCH" >/dev/null 2>&1; then
  git -C "{home-repo}" worktree add "$DOCS_WT" "origin/$DOCS_BRANCH" --track -b "$DOCS_BRANCH"
else
  git -C "{home-repo}" worktree add "$DOCS_WT" origin/main -b "$DOCS_BRANCH"
fi
```

   An existing worktree for the branch is reused with its files (fast-forwarded only when clean); a branch already on the remote is checked out tracking `origin/docs/plan-{session}`; otherwise the worktree is created from `origin/main` with `-b`. **Never force-remove it** — no `worktree remove --force`, no deleting the branch; a worktree on a different branch stops the command with the message above and nothing is written. Spec files live at `$DOCS_WT/{SPEC_PATH}`. Shell variables do not persist between Bash calls — re-derive `DOCS_WT` (the same path expression) in any later call that uses it.

2c. **Resolve session documents, spec number, repos and owner (PLU-3.2).** Runs on both paths.

   **Session read.** One call: `GET $SHIPWRIGHT_TASK_STORE_URL/sessions/{session}` (header `Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN`). A `404` means a new session. Otherwise the response carries `homeRepo`, `owner` and `documents[]` (`kind`, `number`, `path`, `repos`, `prUrl`) — that one response is everything the store has to say before the document write.

   **Existing content.** The document rows decide which specs exist; file *content* is read from the docs worktree from step 2b2 (spec files, `PLAN.md`, any prior spec you reference) at `$DOCS_WT/planning/{session}/…` — it is on the open docs branch and already holds the latest passes, wherever the previous pass ran.

   **Home repo.** The home repo is the repo this command runs in (`{repo}` from step 2b). If the session exists and its `homeRepo` (or a document's `repo`) differs from `{repo}`, **stop** and print `Session {session} already lives in {home repo} — its documents are at planning/{session}/ in that repo. Run $shipwright:prd {session} there.` Write nothing.

   **Next spec number.** Take the highest spec number across the session's document rows and the spec files found in `$DOCS_WT/planning/{session}/` (`PRODUCT-SPEC.md` counts as spec 1 — the legacy file is spec 1 and keeps its name; `SPEC-{NNNN}.md` counts as `NNNN`). The new spec is that number plus one, zero-padded to four digits: `SPEC-{NNNN}.md`. A session with no specs gets spec 1; a session whose only spec is a legacy `PRODUCT-SPEC.md` gets `SPEC-0002.md` — never rename or overwrite the legacy file. `{SPEC_FILE}` is the new file name.

   **Interim spec-1 filename (until PLU-4.2).** `plan-session` today reads only `planning/{session}/PRODUCT-SPEC.md`, so spec 1 of a session that has no specs yet is written as `PRODUCT-SPEC.md` (header `spec=0001`, registered as number 1) rather than `SPEC-0001.md`. Specs 2 and up use `SPEC-{NNNN}.md`. Once `plan-session` reads numbered specs (PLU-4.2), spec 1 becomes `SPEC-0001.md` too.

   **Repos.** `{repos}` = the `--repos` list (trimmed, de-duplicated) plus `{repo}` if absent, home repo first.

   **Owner.** Resolve in this order, first hit wins: `--owner`; then an email the user asked the agent to remember (keyed to the Slack sender when there is one); then the sender email in the `[Name <email>]:` prefix of the requesting message; then, only in a local interactive run, ask and offer to remember the answer; otherwise blank. Never use `git config user.email`. A missing owner never blocks the run. Only a **new** session needs one: it is sent once, on the step 4a document write, and sets the session's owner (owners live on sessions, never on tasks). For an existing session send nothing; to change an existing owner use `PATCH /sessions/{slug}` (see the task-store skill). **Never write the owner (or any email) into the spec file, its header line, the PR title or the PR body.**

   **Phase 0 summary (chat).** Condense to a headline plus at most 3 bullets plus the spec path as the link, ask last, per the Chat Message Rules: bullet 1 `Detected repo: {repo}` and `Spec: {SPEC_PATH}`, bullet 2 `Repos: {repos}`, bullet 3 (optional) one line on what the docs/research already made clear. Then end with the ask, e.g. `Look right? 1 yes / 2 correct something`, so the user can fix any of them before investing time in the session. Do not paste doc excerpts or research output.

3. **Read project documentation** (lightweight scan — highlights only, no deep code dive):
   - `AGENTS.md` — conventions, architecture decisions, and constraints
   - `README.md` — project overview and current capabilities
   - `docs/` directory (if it exists) — scan for markdown files and read the ones most likely to describe existing features, modules, or architecture (e.g., `docs/architecture.md`, `docs/api.md`, `docs/features/`). Skip changelogs, license files, and contributor guides.

   **Goal**: Build a high-level picture of what the project currently does, what modules exist, and what patterns are established. Use this to:
   - Skip questions whose answers are already obvious from the docs
   - Ask informed questions ("your README mentions a notification system — is this extending that or something new?")
   - Surface relevant existing capabilities before the user describes requirements
   - Populate Technical Constraints with known conventions (e.g., "uses repository pattern for data access")

4. **Research existing context**: Spawn the `agents/researcher.md` agent with the task: "Based on the project documentation, summarize: (1) the project's current feature set and key modules, (2) architectural patterns a new feature should follow, (3) any existing utilities or abstractions available for reuse." Use the output to further enrich your understanding before asking questions — don't surface what the docs already made clear.

Store detected toolchain, detected repo name, `{SPEC_PATH}`, `{repos}`, `{owner}` (new session only), doc findings, and research output for use in Phase 1 (to inform questions), Phase 2 (to enrich technical considerations), and Phase 4 (writing, registering and opening the docs PR).

## Full Spec or Roadmap First

Asked once, after Phase 0 and before Phase 1. **Skip it when `PRD_SUBAGENT_TYPE` is non-empty**: the configured methodology dispatch, including its fallback to the built-in flow, produces a full spec. A run with nobody to answer (e.g. `--autonomous`) is not asked either and takes the full spec.

Ask as its own message:

```
Full spec, or a roadmap first?
• Full spec: detailed questions, one spec ready for $shipwright:plan-session
• Roadmap first: every phase at a high level, detail left until each is planned
1 full spec / 2 roadmap first
```

The idea **looks big** when it needs several phases that must land in order, spans several repos, bundles several independent features, or migrates something that has to keep working along the way. Judge from the requesting message, the session name, `{repos}` and the Phase 0 findings. When it looks big, add a line above the options: `This looks big ({reason}) — I'd suggest 2.` The user's answer wins.

- `1 full spec` — continue to Phase 1. Everything from there is unchanged.
- `2 roadmap first` — go to **Roadmap Mode**.

**When the session already has a roadmap** (`$DOCS_WT/planning/{session}/ROADMAP.md` exists, there or on `origin/main`), ask this instead: `This session has a roadmap. 1 write a full spec / 2 update the roadmap`. `1` continues to Phase 1; `2` goes to Roadmap Mode.

## Phase 1: Interactive Discovery

Ask these questions **one at a time**. Wait for a complete answer before asking the next question. Do not ask multiple questions in the same message.

After each answer, probe if it's vague. Examples:
- "Can you give me a specific example of that?"
- "What would that look like from the user's perspective?"
- "What would you check to confirm that's working?"

**Question sequence:**

### Q1 — Session Name (skip if {session} is already descriptive)
```
What are we building? Give this a short name for the planning folder.
(e.g., "workspace-switcher", "payment-integration", "auth-refactor")
```

### Q2 — Problem Statement
```
What problem are we solving? (1-3 sentences — be specific)
What's broken, missing, or painful today?
```

### Q3 — Users
```
Who will use this? Describe the primary user(s) and what they're trying to accomplish.
```

### Q4 — Core Features (breadth first)
```
What are the key capabilities this needs to have?
List them briefly — we'll go deeper on each one.
```

### Q4a — Feature Depth (repeat for each feature from Q4)
For each feature mentioned, ask these follow-up questions in sequence:

```
Walk me through how [{feature}] works from the user's perspective.
What does the experience look like start to finish?
```

```
What does "done" look like for [{feature}]?
What would you check or test to confirm it's working?
```

```
Any specific technical requirements or constraints for [{feature}]?
(APIs to call, performance requirements, existing code to integrate with)
```

If a feature turns out to contain multiple sub-features, split them and treat each as a separate feature with its own depth probes.

### Q5 — Technical Constraints
```
Are there any technical constraints I should know about?
(frameworks, APIs, performance requirements, integration points, things that must not change)
```

### Q6 — Out of Scope
```
What is explicitly NOT part of this work?
What should we avoid touching or implementing, even if it seems related?
```

### Q7 — Priorities and Sequence
```
Are any features higher priority than others?
Is there a delivery sequence that matters — things that must be built before others can start?
```

### Q8 — Open Questions → Drive to Decisions
```
Are there any decisions we haven't made yet, or things you're unsure about?
```

For each item the user raises, do NOT simply record it as an open question. Instead, drive it to a decision:

1. **If the user has a preference**: record it as a Resolved Decision with their rationale.
2. **If the user is genuinely unsure**: propose a sensible default based on codebase patterns from Phase 0/2 research, and ask: "Shall I go with {default} as the default? You can revisit this before plan-session." Record the accepted default as a Resolved Decision, noting it was chosen as a default and can be changed.
3. **If resolution requires external sign-off** (e.g., security team, legal, another team's API): record the dependency as a Resolved Decision with a note that the blocker must be resolved before plan-session can begin — and flag it explicitly so the user knows the session is blocked on this.

The goal: every uncertainty that enters Q8 exits Q8 as a decision or a named blocker with an owner. **Do not write "TBD" or "defer to plan-session" — those are not decisions.** Plan-session cannot generate tasks from unresolved questions; the PRD session is the place to resolve them.

### Q9 — Success Criteria
```
How will you know this is done?
What does a successful outcome look like — from both the user's perspective and technically?
```

## Phase 2: Research Enrichment

After completing all discovery questions, spawn the `agents/researcher.md` agent with:
- The feature list gathered in Phase 1
- Task: "For each of these features, identify: (1) existing code patterns or utilities in this codebase that should be reused, (2) any relevant external APIs or libraries, (3) architectural constraints or risks the planning session should account for, (4) complexity risks — things that look simple in the spec but may be disproportionately complex in the code, require refactoring tightly coupled areas, or introduce unjustified complexity. For each complexity risk, describe the technical concern and its likely business impact (scope creep, timeline, fragility). (5) the specific existing files this feature will touch or modify (for the Source Map field — list file paths, not just directories). (6) which test layer owns coverage for this feature (unit / integration / smoke / e2e) and a one-sentence justification based on whether the feature has I/O, calls external services, tests HTTP route contracts, or requires browser-driven flows."

Store the research output — it feeds both Phase 2b and Phase 3.

For each feature, extract from the researcher output:
- **Source Map**: the list of existing files the feature touches (used to populate the per-feature Source Map field in the spec)
- **Test layer**: the recommended layer and rationale (used to populate the per-feature Testing Strategy field and the top-level Testing Strategy table)

## Phase 2b: Complexity Review (PO Decision Gate)

If the researcher identified any complexity risks, present them to the user **in plain language** before drafting the spec. Translate every technical concern into terms a non-technical product owner can act on.

Present one flag per message, as a headline plus at most 3 bullets, ask last (Chat Message Rules):
```
⚠ {Feature name} — {one-line plain-English reason it's harder than it looks}
• Impact: {what this costs, e.g. "doubles the scope"}
• Simpler version: {concrete suggestion for a smaller version}
How to handle? 1 keep as-is / 2 simplify / 3 flag for engineering
```

Example translations:
- "touches shared auth middleware" → "Changing this affects login across the whole app — more things could break, more testing needed"
- "missing abstraction needed first" → "Before we can build this, we'd need to build some underlying plumbing first — that's extra scope you may not have accounted for"
- "no test coverage in billing" → "The billing area has no safety nets right now — changes here carry more risk until we add them"

Each flag message ends with the ask ("How to handle?"). Wait for their answer before moving on. Record their decision — it will be reflected in the spec as a Resolved Decision, not as a deferred question.

If no complexity risks were found, skip Phase 2b entirely and proceed to Phase 3.

## Phase 3: Draft the spec

Generate the spec using the template from `references/product-spec-template.md`. A new file starts with the template's header line (`<!-- shipwright: session={session} repos={repos} spec={NNNN} -->`) — session, repos and spec number only, never the owner. Fill the required `**Repos**` line from `{repos}`, and give every Source Map entry the repo its file lives in.

Fill in each section from your gathered information:
- Map Q2 → Problem Statement
- Map Q3 → Users & Context
- Map Q4 + depth probes → Features (one section per feature)
- Map Q5 → Technical Constraints
- Map Q6 → Out of Scope
- Map Q7 → Priorities & Sequence
- Map Q8 decisions (driven to resolution) → Resolved Decisions
- Map Q9 → Success Criteria
- Map Phase 2 output → Technical Considerations per feature
- Map Phase 2 file enumeration → Source Map per feature (list of existing files the feature touches, each tagged with its `org/repo`)
- Map Phase 2 test-layer probe → Testing Strategy per feature + top-level Testing Strategy table
- Map Phase 2b decisions → adjust feature scope if simplified, or add to Resolved Decisions if flagged for engineering (with the decision recorded as "flagged for engineering review before implementation")

**Acceptance criteria format:** Every feature must have at least one acceptance criterion written as a testable checkbox:
- `- [ ] {Specific, observable, testable outcome}` 
- Good: `- [ ] User can switch workspaces without losing unsaved work`
- Bad: `- [ ] Feature works correctly`

At least one criterion per feature must map to automated verification (a test, type check, or lint) — a criterion only a human can confirm does not count toward this.

**Resolved Decisions vs. requirements:** If something was uncertain, it must have been driven to a decision in Q8 and recorded in Resolved Decisions. Do not write "TBD" or leave decisions deferred — plan-session cannot generate tasks from unresolved questions. The only acceptable entry in Resolved Decisions that is not yet resolved is a named external blocker with an explicit owner.

Write the full draft to `$DOCS_WT/{SPEC_PATH}` (the step 2b2 docs worktree); it keeps all the detail. In chat, do **not** paste section text. Walk the draft one section at a time, presenting for each section a bullet summary (3-5 bullets, each a short phrase, not the section's prose) with the ask **last**:

```
Goals: {X}, {Y}, {Z}.
Look right? 1 yes / 2 adjust
```

Wait for the answer before the next section. `2 adjust` means ask what to change, apply it to the draft, and re-summarize that section. The complete section text is still written to the spec file.

## Phase 4: User Review and Finalize

1. Do not paste the assembled spec into chat. Give a headline plus at most 3 bullets (feature count, the biggest decision, any external blocker) and the spec file path.
2. Ask last:
   ```
   Full spec is at {SPEC_PATH}. Save it as-is? 1 yes / 2 adjust
   ```
3. Iterate on feedback until the user approves
4. Write the approved spec to `$DOCS_WT/{SPEC_PATH}` (the step 2b2 docs worktree; new files start with the header line from Phase 3; the file never contains the owner).
4a. **Register the document and close the initiative (one call).** `POST $SHIPWRIGHT_TASK_STORE_URL/documents` with `{"session": "{session}", "kind": "spec", "number": {N}, "repo": "{repo}", "path": "{SPEC_PATH}", "repos": [{repos}]}` plus the run stamp: run `bun run "../../../scripts/stamp.ts"` and merge its JSON (`pluginVersion`, `model`, `ranBy`) into the body, e.g. `jq -n ... --argjson stamp "$(bun run "../../../scripts/stamp.ts")" '{...} + $stamp'`. The store keeps the first stamp; if the script fails, send the registration without it. Add `"originTaskId": "{task-id}"` when `--initiative {task-id}` was passed: the store then closes that open `initiative`/`idea`/`prd` task (`done`, `source` = the spec path, `specDocumentId` linked), only links an already-closed one, and leaves anything else alone — there is no separate close-out call. Add `"owner": "{owner}"` only for a new session (it sets the session owner; first one wins). Do not send `state`, `title` or a document `owner` on an existing session. The write is idempotent on `(session, kind, number)`. Keep the returned `id` as `SPEC_DOC_ID`. A failure prints a warning and continues.
4b. **Open the docs PR and record it.** One script call does the whole step — staging of the spec file in the docs worktree passed as `--worktree`, the mechanical secret-pattern scrub, reuse of the open `docs/plan-{session}` PR or a new `docs/plan-{session}` / `docs/plan-{session}-{n}` PR, the `shipwright` label — and then PATCHes `prUrl` on the document. It prints the PR URL (empty when none) and never fails the command:

```bash
bun "../../../scripts/open-docs-pr.ts" --session "{session}" \
  --worktree "$DOCS_WT" \
  --file "{SPEC_FILE}" \
  --title "docs(planning): add {session} {SPEC_FILE%.md}" \
  --body "Spec \`{SPEC_FILE}\` for session \`{session}\`." \
  --doc "spec:{N}:$SPEC_DOC_ID"
```

   Omit `--doc` when step 4a returned no id. If the script prints a warning or an empty URL, print `⚠ Spec PR not opened — {reason}` and continue: the spec is already on disk. If the repo has its own stricter hygiene (banned-string scan, AGENTS.md rules), apply that too before running it. Surface `Spec PR: {url}` in the Phase 5 summary.
5. **Link to the plan visualization (additive — never blocks the spec).** The
   spec write above is complete and unchanged; this step only
   surfaces a shareable link to the session view for what was just written.
   Skip cleanly when the admin app base URL is not configured.

   ```bash
   if [ -z "$SHIPWRIGHT_ADMIN_APP_BASE_URL" ]; then
     echo "⏭ Plan viz skipped — SHIPWRIGHT_ADMIN_APP_BASE_URL unset."
   else
     PLAN_VIZ_URL="${SHIPWRIGHT_ADMIN_APP_BASE_URL%/}/admin/sessions/{session}"
   fi
   ```

   When `SHIPWRIGHT_ADMIN_APP_BASE_URL` is set, surface the constructed URL in
   the Phase 5 summary as `Plan viz: {url}`. If the step printed a skip notice
   instead, omit that line and proceed — the spec is already written and the
   command must never block on visualization.

   When (and only when) a URL was produced, also emit `[plan:{url}]` on its own
   line — the agent strips this marker and posts a "View plan" link to the
   bound Slack channel/thread. Omit it if the step was skipped.

## Configured Methodology Dispatch (PRM-1.2)

**Skip this entire section when `PRD_SUBAGENT_TYPE` is empty** — the built-in step 2 onward
through Phase 4 already produced the spec; proceed straight to Phase 5. Everything
below runs only when Phase 0's resolution subsection resolved `PRD_SUBAGENT_TYPE` to a
non-empty value, in which case step 2 onward through Phase 4 were skipped and this section
produces the spec in their place.

### Inputs

Per `plugins/shipwright/references/methodology-contracts/prd.md` (PRM-1.1), prd has
no pre-assembled input payload the way review, patch, merge, and plan-session do — the only
inputs are:

- **Session folder name** — `{session}`.
- **`specPath`, `specNumber`, `repos`, `owner`** — resolved in step 2c: `{SPEC_PATH}`, its spec number, the repo list, and the owner (held for the document write only — the subagent must never write it into the file).
- **Live human interaction** — the configured subagent conducts its own discovery questions,
  research, complexity review, and drafting directly with the human, one turn at a time,
  exactly as the built-in Phases 1 through 4 do. There is no pre-gathered answer set to hand
  it.

### Dispatch

Dispatch via the `spawn_agent` tool (this skill instructs you to spawn the agent, so the tool accepts the call; begin its `message` with the qualified `$shipwright:<name>` mention of the agent type, with no mention for `general-purpose`, and accept a leading `$` on a configured type; set `model` to a slug, where a tier name is looked up in the Model tiers section of AGENTS.md and a slug passes through; for parallel fan-out make several `spawn_agent` calls in one turn) with `agent-type: PRD_SUBAGENT_TYPE` and
`wait_agent` on the spawned agent (for a fan-out, one `wait_agent` on all targets; re-wait on a timeout until every agent is final; the child's final message is its result) — this command is always invoked directly by a human in an
interactive session (never by `loop-orchestrator.ts`; prd has no `check-prd.ts` candidate
provider, see the Shipwright plugin's Design Constitution), so the foreground
dispatch lets the subagent run its own live, turn-by-turn Q&A directly with that same human
instead of returning a single batch response for this command to relay.

Pass a single prompt block that:

1. Points the subagent at `plugins/shipwright/references/methodology-contracts/prd.md` as the
   contract it must satisfy, and at
   `plugins/shipwright/references/product-spec-template.md` as the required output template.
2. Supplies the session folder name (`{session}`), the target output path
   (`$DOCS_WT/{SPEC_PATH}`), the spec number and the repos, and tells it to start the file with the
   template's header line and fill the required `Repos` line — and never to write the owner.
3. States that it must conduct its own interactive discovery, research, and complexity-review
   process directly with the human (one question at a time, driving every uncertainty to a
   resolved decision or a named blocker — no "TBD" markers), present the assembled spec for
   approval, and write the finished spec to that exact path once the human approves it.

This command does not relay questions or answers on the subagent's behalf — the dispatch is a
single blocking call that returns only once the subagent has finished its own end-to-end
session and written (or failed to write) the file.

### Structural Validation

Once the dispatch returns, check the following before proceeding to Phase 5 — this is a
structural sanity check, not a re-grading of content quality (probing depth, decision
rationale, acceptance-criterion wording, etc. stay the configured subagent's responsibility
per the contract's Scope section):

1. `$DOCS_WT/{SPEC_PATH}` exists and is non-empty.
2. It contains every required top-level section heading from the contract's Required Sections
   list: `Overview`, `Problem Statement`, `Users & Context`, `Features`,
   `Repos` (the required `**Repos**` line), `Technical Constraints`, `Scope`,
   `Priorities & Sequence`, `Testing Strategy`, `Resolved Decisions`, `Success Criteria`.
3. It contains no unresolved `TBD` marker (case-insensitive) — the contract's quality bar
   requires every uncertainty be driven to a decision or a named blocker before the file is
   written.
4. Every `### Feature` section contains at least one checkbox acceptance criterion (a line
   starting `- [ ]`) — the contract's quality bar requires one per feature. This counts
   checkboxes only; whether each criterion is well written stays out of scope here.

### Malformed or Failed Response (PRM-1.2)

If the `spawn_agent` tool (this skill instructs you to spawn the agent, so the tool accepts the call; begin its `message` with the qualified `$shipwright:<name>` mention of the agent type, with no mention for `general-purpose`, and accept a leading `$` on a configured type; set `model` to a slug, where a tier name is looked up in the Model tiers section of AGENTS.md and a slug passes through; for parallel fan-out make several `spawn_agent` calls in one turn) dispatch itself fails (errors, or `PRD_SUBAGENT_TYPE` names an
invalid/nonexistent `agent-type` from a misconfigured override), or Structural Validation
above fails, retry once with the same `PRD_SUBAGENT_TYPE` and the same prompt.

If the retry also fails Structural Validation (or fails to dispatch at all), **fall back to
running the built-in flow inline**, starting from Phase 0 step 2 (toolchain detection) below,
through Phase 4 — the same steps that were skipped when `PRD_SUBAGENT_TYPE` first resolved
non-empty.

Unlike `plan-session.md`'s PSM-1.2, which abandons the session outright when its configured
methodology fails after retry (its built-in decomposition needs a live codebase-exploration
and design pass this command's main thread doesn't already know how to re-run inline), prd's
built-in path is exactly the same interactive Q&A this main thread already runs
unconditionally today — so falling back here costs the human a restarted conversation, not a
lost session with nowhere to go. Print a one-line note first:

```
⚠ Configured prd methodology {PRD_SUBAGENT_TYPE} failed after retry — falling back to the
built-in PRD flow.
```

Either way — configured subagent success, or fallback to the built-in flow — Phase 5 always
runs against a real, structurally valid spec on disk. Steps 4a-4b (register and close the initiative, then the docs PR) run after either path, once the file is validated.

## Phase 5: Summary and Next Steps

Phase 5 is path-agnostic (PRM-1.2): it runs identically whether Phase 0 step 2 through Phase
4 ran inline above, or that flow was replaced by the Configured Methodology Dispatch section
— either way, a structurally valid spec is already on disk by the time this
phase runs. On the built-in path the counts below (features, requirements, acceptance
criteria, resolved decisions, external blockers) come from the in-session Phase 1-4 tally;
on the dispatch path no such tally exists in this thread, so
derive every count directly from the written spec (its `### Feature N` headings,
`Requirements`/`Acceptance Criteria` bullets, and `Resolved Decisions` entries) instead.

**Two figures are the exceptions — neither is reconstructable from the artifact, so scope
both out on the dispatch path:**

1. **`Complexity Flags` — omit the line entirely.** Per Phase 3's mapping rule, a Phase 2b
   flag the user accepted as-is ("Keep as-is") is reflected nowhere in the spec file —
   only a "Simplify" (folded into the feature's own scope) or "Flag for engineering review"
   (written to Resolved Decisions) decision leaves any trace. `N reviewed` and `N accepted`
   therefore cannot be reconstructed from the artifact alone on the dispatch path, where no
   in-session tally exists. Omit the `Complexity Flags:` line entirely when printing from the
   dispatch path; keep it, using the live Phase 2b tally, on the built-in path.
2. **`Resolved Decisions` — drop the Q8/Phase-2b parenthetical, keep the total.** Per
   `references/product-spec-template.md`, a Resolved Decisions entry is written as
   `- **{topic}**: {decision} — Rationale: {why}` — no entry is tagged with which phase
   produced it, and on the dispatch path neither Q8 nor Phase 2b ran in this thread. The
   total is countable from the artifact's `Resolved Decisions` bullets; the
   `(N driven from Q8, N from Phase 2b)` split is not. Print just
   `Resolved Decisions: {N decisions recorded}` on the dispatch path; keep the parenthetical,
   using the live Q8/Phase 2b tally, on the built-in path.

The summary is condensed — a headline, at most 3 bullets, and links (Chat Message Rules). Per-feature requirement and criteria counts, and the full lists, live in the spec file and PR, not in chat. The block is a template: drop any line that does not apply, and fold the remaining counts into the 3 bullets.

Print:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
PRD COMPLETE — {N} features, spec at {SPEC_PATH}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
• Resolved Decisions: {N decisions recorded (N driven from Q8, N from Phase 2b)}   ← drop the parenthetical on the dispatch path
• Complexity Flags: {N reviewed — N simplified, N accepted, N flagged for eng}   ← omit this bullet on the dispatch path
• External Blockers: {N items require external resolution before plan-session}
Spec PR: {url}    ← omit if the docs PR was skipped or failed
Plan viz: {url}   ← omit if the render step was skipped

NEXT: /plan-session {repo} {session}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

⚠ Do NOT skip /plan-session. It is the ONLY command that writes tasks to
the task store, which is the queue `/dev-task` reads from. Bypassing it
leaves the queue empty or stale and breaks the pipeline.

If the work feels trivial, `/plan-session` will produce a single small task —
that is the correct fast path. "Small" is NOT a reason to skip planning.
```

Substitute `{repo}` with the value detected in Phase 0 step 2b. The handoff line must contain two arguments, `{repo}` then the session: `plan-session` still requires `repo` as its first argument. It drops to `NEXT: /plan-session {session}` once `plan-session` takes the session alone (PLU-4.2).

When `{SPEC_FILE}` is a `SPEC-{NNNN}.md` file (spec 2 or later), print one more line under the handoff: `⚠ plan-session does not read SPEC-{NNNN}.md files yet (PLU-4.2) — it plans from PRODUCT-SPEC.md only.`

On the dispatch path, drop the `Complexity Flags:` line from the printed summary entirely and
print `Resolved Decisions:` with only its total (see the two exceptions above the template)
rather than printing a partial or guessed count.

---

## Roadmap Mode

Reached only from **Full Spec or Roadmap First**; Phases 1 through 5 do not run. The output is `planning/{session}/ROADMAP.md`, in the format in `../../../codex/references/roadmap-format.md` — read it first. It is a planning file and is not a registered spec document: `{SPEC_FILE}` and `{SPEC_PATH}` from step 2c are not used and no spec number is taken.

1. **Existing roadmap.** If `$DOCS_WT/planning/{session}/ROADMAP.md` exists (there or on `origin/main`), this run updates it. The docs worktree can lag the default branch, so compare first (`git -C "$DOCS_WT" diff origin/main -- planning/{session}/ROADMAP.md`) and carry anything newer on `origin/main` into the worktree copy; if you cannot tell which is newer, ask. Then read it, ask what should change, settle that as in step 3, show the proposed changes, and edit the file in place only after the user approves. Never overwrite or regenerate it. Then go to step 5.

2. **Research and propose.** If neither the request nor the docs say what the goal is, ask that first. Spawn the `agents/researcher.md` agent with: "For this goal, identify the phases that get there, the repos each touches, what each depends on, what is live after each one, what it could break, and whether it can ship on its own." Then propose **all** the phases at once — do not ask the user to list them.

3. **Settle.** Ask only about **goal, decisions and order** (what is out of scope is a decision), one question per message (Chat Message Rules). Do not run Q1–Q9 or Phase 2b: feature detail and acceptance criteria wait until a phase is planned. A question only one phase needs answered goes under Open Questions with that phase.

4. **Write and approve.** Write the roadmap to `$DOCS_WT/planning/{session}/ROADMAP.md`. Do not paste it into chat; send this and iterate until approved:
   ```
   {N} phases: 1 {name} → 2 {name} → …
   Draft is at planning/{session}/ROADMAP.md
   Save it as-is? 1 yes / 2 adjust
   ```

5. **Open the docs PR.** Skip step 4a: never call `POST $SHIPWRIGHT_TASK_STORE_URL/documents` for a roadmap, so this run writes nothing to the task store. A new session is created there when its first phase is planned, and `--owner` is not recorded here. Call the step 4b script without a document:

```bash
bun "../../../scripts/open-docs-pr.ts" --session "{session}" \
  --worktree "$DOCS_WT" \
  --file "ROADMAP.md" \
  --title "docs(planning): {add|update} {session} roadmap" \
  --body "Roadmap for session \`{session}\`."
```

   As in step 4b, the repo's own hygiene rules apply first, and a warning or empty URL prints `⚠ Roadmap PR not opened — {reason}` and continues. Skip step 5 too (no plan link, no `[plan:…]` marker).

6. **Summary.** With `--initiative`, leave that task open — there is no spec to close it against — and add the line `Initiative {task-id} stays open: no spec registered yet.` Then print:

```
ROADMAP COMPLETE — {N} phases, at planning/{session}/ROADMAP.md
• Open questions: {N}
Roadmap PR: {url}    ← omit if not opened

NEXT: $shipwright:plan-session {repo} {session}
plan-session does not read ROADMAP.md yet — describe the phase to it,
e.g. "phase 1 of planning/{session}/ROADMAP.md: {scope}"
```

   Add `--repos` (the phase's repos), and `--owner` / `--initiative` if this run had them, to that command. Passing `--initiative` there closes the task once that plan is written.

---

## Important Notes

- **One question at a time** — never ask multiple questions in the same message
- **Probe vague answers** — ask for examples and specific outcomes before moving on
- **Don't invent requirements** — if you're uncertain, raise it in Q8 and drive it to a decision or named blocker
- **Feature depth matters** — a feature with unclear acceptance criteria will produce poor tasks in plan-session; invest time here
- **Research before drafting** — Phase 2 surfaces codebase constraints that change what's feasible
- **The PRD is the contract** — plan-session will use it as-is to generate a full task breakdown; what's missing here will be missing in the plan
