---
name: hitl
description: Execute a human-in-the-loop task — loads task context, assists with infra execution, marks done on exit
argument-hint: "{task-id}"
---

# HITL

Load a human-in-the-loop task from the task store, display a condensed summary of its context (headline, essential
`## Human steps`, and a link), assist with hands-on execution (no tool
restrictions — terraform, helm, kubectl, gcloud, and all infra tooling are fair game), and
mark the task `done` when the human confirms completion.

**This skill runs interactively. Pause and assist the human through each step.**

> **Task store setup:** This command reads and updates tasks in the Shipwright task store. If `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is missing, invoke `{% cmd shipwright:task-store %}` for setup instructions. For local HITL use, create an admin token with the Agent ID field left blank.

---

## Step 1: Parse Arguments

Extract the task ID from `{% args %}`:

```bash
TASK_ID="{% args %}"
```

If `{% args %}` is empty, print and stop:
```
Usage: {% cmd shipwright:hitl %} {task-id}
Example: {% cmd shipwright:hitl %} HIT-3.1
```

---

## Step 2: Load Task

Query the task store by ID:

```bash
TASK_JSON=$(curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID")
```

If `TASK_JSON` is empty or an error, print and stop:
```
✗ Task not found: {TASK_ID}
  Check the ID and try again, or run the task store query manually:
  curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" "$SHIPWRIGHT_TASK_STORE_URL/tasks/{TASK_ID}"
```

Extract fields:

```bash
TASK_TITLE=$(echo "$TASK_JSON" | jq -r '.title // empty')
TASK_DESC=$(echo "$TASK_JSON" | jq -r '.description // empty')
TASK_STATUS=$(echo "$TASK_JSON" | jq -r '.status // empty')
TASK_HITL=$(echo "$TASK_JSON" | jq -r '.hitl // empty')
TASK_LAYER=$(echo "$TASK_JSON" | jq -r '.layer // empty')
TASK_AC=$(echo "$TASK_JSON" | jq -r '.acceptanceCriteria // empty | if type == "array" then .[] else . end')
TASK_PR=$(echo "$TASK_JSON" | jq -r '.pr // empty')
```

---

## Step 3: Check HITL Field

If `TASK_HITL` is empty or not `"true"`:
```
⚠ This task does not have hitl: true — proceeding anyway
```

Continue regardless.

---

## Step 4: Display Task Header

Print a condensed header — headline, essential steps, link — never the full task dump. Keep it to
one phone screen (this often runs in Slack):

```
🛠 HITL {TASK_ID}: {TASK_TITLE}  [{TASK_LAYER or "—"} · {TASK_STATUS}]
{one-sentence summary of what is needed, from TASK_DESC}
```

### 4a. Essential Steps

If `TASK_DESC` contains a `## Human steps` section (case-insensitive), print it as a numbered list of
at most ~5 essential steps, each one line (find the heading, capture up to the next `##` heading or
end of string; merge or trim lines to fit). With no such section, summarize the acceptance criteria
the same way. Do not reprint the description or the full acceptance-criteria list.

### 4b. Link and Ask (last)

End the printout with a link for detail (the task's PR URL when `TASK_PR` is set, otherwise
`$SHIPWRIGHT_TASK_STORE_URL/tasks/{TASK_ID}`), then the ask or next action as the **last line**:

```
Details: {link}
Ready for step 1? Say "go" to start, or tell me which step to pick up.
```

---

## Step 5: Assist with Execution

Enter interactive assist mode. Help the human execute the task steps.

**No tool restrictions apply.** All of the following are allowed and expected:
- `terraform plan` / `terraform apply`
- `helm upgrade` / `helm install` / `helm diff`
- `kubectl apply` / `kubectl get` / `kubectl logs` / `kubectl exec`
- `gcloud` commands (GKE, Cloud SQL, Cloud Run, IAM, etc.)
- `aws` commands (EC2, ECS, RDS, S3, IAM, etc.)
- `az` commands (Azure CLI)
- Database migrations, SQL queries
- Certificate rotation, secret management
- Any other infra tooling the task requires

Guide the human through each step of the `## Human steps` section (if present) in order.
For each step:
- Explain what the command does before running it
- Help interpret output and diagnose errors
- Suggest next steps if something unexpected happens

If the human asks for help with a step, provide the relevant commands and context.

---

## Step 6: Mark Task Done

When the human confirms the task is complete (e.g. says "done", "finished", "all good",
"mark it done", or similar):

**First, check if a PR resulted from this HITL session.** If `TASK_PR` is set (a non-empty
PR number/URL), a PR was created during this session and needs the normal review/patch/merge
lifecycle — do not mark the task `done`. Instead, warn the human:

```
⚠ A PR resulted from this HITL task (pr: {TASK_PR}) — it needs the normal review/patch/merge
  lifecycle, not a direct "done" mark. We'll clear the hitl flag so the PR can flow through
  candidacy, but we'll leave the task status as-is so it re-enters the queue.
```

Then proceed to Step 6c below, but **only PATCH `hitl: false`** (skip the status:"done"
update — leave status as-is). The task will re-enter normal candidacy once hitl is cleared.

If `TASK_PR` is empty (purely standalone infra work), proceed normally with both steps below.

1. First run **Step 6a** or **Step 6b** below if either applies to this task (they are mutually exclusive: 6a gates on credential rules, 6b on scanner-finding rules).
2. Then mark the task done in the task store as described further down (**Step 6c**), which
   also includes an optional outcome-note prompt.

### 6a. Offer Secret-Finding Suppression

**Gate:** parse `TASK_DESC` for a trailer line of the form
`Rule: {rule} | Severity: {severity} | Tier: {tier} | HITL: true | requires-credential-action: true`
(this is the exact format `security-fix/SKILL.md` Step 6q.5 writes for credential-rotation
tasks). Extract `{rule}`.

- If `TASK_DESC` has **no `Rule:` line** at all (this HITL task did not originate from
  `{% cmd shipwright:security-fix %}`), **skip this sub-step entirely** and proceed straight to
  marking the task done, unchanged from today.
- If `{rule}` is **not** `gitleaks-secret` or `hardcoded-credential`, skip this sub-step
  entirely and proceed straight to marking the task done.
- Otherwise ({rule} is `gitleaks-secret` or `hardcoded-credential`), continue below.

**Why this exists:** a committed secret's exposure can't be undone by a code edit — the
full-history secret scan will keep re-detecting the same commits every subsequent scan
unless the human's disposition is recorded somewhere the scanner itself respects
(`.betterleaksignore`). Without this, a human closing the task as a false positive today gets
an identical task re-filed next week.

**Ask the human two distinct questions — do not conflate them:**

1. "Which of the findings listed above (if any) are **confirmed false positives** you want
   to permanently suppress via `.betterleaksignore`?"
2. "Which of the findings (if any) were closed because the **credential was rotated/revoked**?"

These are separate human answers. Suppression is **never offered for rotated credentials** —
never for a finding closed via rotation. An old fingerprint from a rotated secret is
harmless to leave undetected, but suppression must only ever be applied to findings the
human explicitly confirms as false positives. If a finding is rotated, it needs no
`.betterleaksignore` entry at all; just let it be. Only the false-positive-confirmed findings
are candidates for `.betterleaksignore` — even when the same task has a mix of some findings
rotated and some false-positive, ask about suppression only for the false-positive subset.

If the human is still deciding, or all findings in this task were closed via rotation (no
false positives to suppress), **skip suppression** and go straight to marking the task done
— this sub-step is additive, not required.

**If the human confirms one or more findings for suppression:**

1. **Resolve each confirmed finding to a value fingerprint.** A `.betterleaksignore` entry is the
   SHA-256 of the exact value, 64 hex characters. It hides that value in every commit, file and
   rule, so tell the human when the same value may also be a real credential elsewhere.
   - Each finding in `TASK_DESC` gives a file and line, and the commit in `<rule> (commit <commit>)`.
     Older tasks may list `commit:file:rule:startLine` instead, or have no commit: then look it up
     with `git blame`/`git log` on that line, or in the finding's PatrolFinding in the task store
     (`GET /patrol-findings`, fingerprint in the task id).
   - From the target repo's root, print the fingerprint without the value. It needs Betterleaks
     v2; when `betterleaks` is not on PATH, download it as `security-scan` Step 3.1 does. Add
     `--config .betterleaks.toml` when the repo has that file:
     ```bash
     set -o pipefail
     betterleaks git . --validate=false --analyze=false --max-archive-depth=0 \
       --silent --log-level error --exit-code 0 --output - |
       jq -nr --arg commit "{commit}" --arg file "{file}" --argjson line {line} '
         input
         | if .schema_version != "1" or .scan.state != "complete" then error("incomplete scan") else . end
         | .findings[]
         | select(.attributes["git.sha"] == $commit and .location.path == $file and .location.start_line == $line)
         | "\(.match.fingerprint) \(.rule_id)"' | sort -u
     ```
     The raw report holds secret values: keep it in the pipe, and never use `-v`, `--validate` or
     `--analyze`, which send them to their providers. A non-zero exit means the check did not run:
     fix the cause and run it again before deciding. Exit 0 with nothing printed means v2 does not
     report the finding, so it needs no entry. More than one line means several values on that line:
     ask the human which rule is the false positive.

2. **Create a worktree for the target repo**, following the standard convention. Use branch
   name `chore/betterleaksignore-suppress-{TASK_ID}` for this suppression PR (a new, distinct
   change from the original credential-rotation task — do not reuse that task's branch):
   ```bash
   git -C repos/{repo} pull
   git -C repos/{repo} worktree add /absolute/path/to/worktrees/{repo}-{branch} origin/main -b {branch}
   ```
   Use an absolute path for the worktree (naming: `{repo}-{branch}`, no timestamps, no
   nesting) per the standard worktree convention.

3. **Append the confirmed fingerprint lines to that repo's root `.betterleaksignore`**,
   creating the file if it doesn't exist. Each appended line carries a comment citing the
   HITL task ID and today's date:
   ```
   # Suppressed via HITL task {TASK_ID} on {YYYY-MM-DD} — confirmed false positive
   {fingerprint}
   ```

4. **Commit, push, and open a PR** in that worktree, using a `fix:` or `docs:` prefix per
   the target repo's own commit-message convention (`fix:` if the repo treats a
   `.betterleaksignore` entry as suppressing a would-be finding/check failure; `docs:` if the
   repo treats it as a non-functional record-keeping change):
   ```bash
   git add .betterleaksignore
   git commit -m "fix: suppress confirmed false-positive secret finding ({TASK_ID})"
   git push -u origin {branch}
   gh label create shipwright --description "Opened by a Shipwright agent" --color 4F8EF7 --force
   gh pr create --title "fix: suppress confirmed false-positive secret finding ({TASK_ID})" \
     --body "Confirmed false positive during HITL review of {TASK_ID}. See task for finding detail." \
     --label shipwright
   ```

5. Then proceed to mark the task done as normal (below).

**If the human declines suppression** (still deciding, or all findings were rotated rather
than false-positive), skip straight to marking the task done — do not block on this
sub-step.

### 6b. Offer Findings Suppression (false positive / accepted risk)

**Gate:** parse `TASK_DESC` for the `Rule:` trailer written by `security-fix` (`Rule: {rule} | Severity: ...`)
or `entropy-fix` (`Rule: {rule.id} | Severity: ... | Domain: ... | HITL: ...`). Map it to a
suppression rule per `references/suppressions-schema.md`:

| Task trailer | Suppression `rule` | `match` key |
|---|---|---|
| `osv-cve` | `osv` | `cve` + `package` |
| `grype-cve` | `grype` | `cve` + `package` |
| `image-cve` | `grype` | `cve` + `package` |
| `posture-*` | `posture` | `path` |
| `access-control-*`, `sast-finding` | `contract` | `class` + `path` |
| `secret-weak-compare`, `secret-in-log`, `authorization-gap`, `credential-outside-client`, `over-broad-grant`, `webhook-unverified`, `injection-risk`, `untrusted-text-in-prompt`, `workflow-job-timeout`, `question-*` | `contract` | `class` (the security entry id in brackets at the end of the finding, e.g. `secrets_in_logs`) + `path` |
| entropy-fix trailer (has `Domain:`) | `entropy` | `file` + `symbol` |

- No `Rule:` line, an unmapped rule (including `gitleaks-secret` / `hardcoded-credential`, which Step 6a
  handles), or a close-out that is **not** a false positive or accepted risk (fixed, rotated, deferred,
  still deciding): **skip this sub-step entirely** and proceed to 6c unchanged.

**Ask the human** which disposition applies: `false_positive` (scanner error; never expires) or
`accepted_risk` (real but tolerated), and for which findings listed in `TASK_DESC`. For the `contract` rule
only `accepted_risk` (with `expires`) is valid: its `class` + `path` key covers the whole file, so record a
false positive there as `accepted_risk` too. The human's close-out
note (or a short prompt) supplies the required `reason`.

**Draft the entry** from the finding and close-out note, using a stable match key with **no line numbers**:

```yaml
- rule: osv
  match: { cve: CVE-2024-1234, package: lodash }
  status: accepted_risk
  reason: {close-out note}
  addedBy: {human's handle}
  date: {YYYY-MM-DD today}
  expires: {date + 90 days}   # accepted_risk only; omit for false_positive
```

`accepted_risk` gets a default `expires` of 90 days from `date` (`defaultExpiry` in
`scripts/suppressions.ts`); the human may choose a different date. `false_positive` never carries `expires`.

**Confirm with the human before anything is written**: print the drafted entry and wait for an explicit
yes. If they decline or edit, revise or skip; never open a PR without confirmation.

**After confirmation:**

1. Create a worktree for the scanned repo with branch `chore/suppress-{TASK_ID}` (absolute path, naming
   `{repo}-{branch}`, as in Step 6a).
2. Append the entry under `suppressions:` in the repo's `.shipwright/suppressions.yml` (create the file with a
   `suppressions:` list if absent).
3. **Validate** with the shared script; fix and re-run until it exits 0:
   ```bash
   bun plugins/shipwright/scripts/suppressions.ts .shipwright/suppressions.yml
   ```
   If the scanned repo does not carry the script, run it from the shipwright plugin install path.
4. Commit, push, and open a small PR (`chore: suppress {false positive|accepted risk} finding ({TASK_ID})`)
   whose body states the rule, match key, status, reason and expiry. PR review is the approval step.
5. Then proceed to 6c as normal.

If the human declines, skip to 6c. This sub-step is additive, never required.

### 6c. Mark Task Done

Ask a brief optional follow-up: "Any outcome note for the record (e.g. 'fixed', 'false
positive — no change needed')? Press enter to skip." If the human provides one, capture it
as `OUTCOME_NOTE`; otherwise leave it empty.

Mark the task done in the task store (or clear the hitl flag if a PR was created), including
`note: OUTCOME_NOTE` only when one was given (omit the field entirely when skipped — do not
send an empty string). Always include `hitl: false` to clear the hitl flag:

```bash
COMPLETED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ -n "$TASK_PR" ]; then
  # PR exists: only clear hitl, leave status unchanged
  if [ -n "$OUTCOME_NOTE" ]; then
    curl -sf -X PATCH \
      -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
      -H "Content-Type: application/json" \
      "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
      -d "$(jq -n --arg note "$OUTCOME_NOTE" \
        '{hitl: false, note: $note}')" | jq .
  else
    curl -sf -X PATCH \
      -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
      -H "Content-Type: application/json" \
      "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
      -d '{"hitl": false}' | jq .
  fi
else
  # No PR: mark done and clear hitl
  if [ -n "$OUTCOME_NOTE" ]; then
    curl -sf -X PATCH \
      -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
      -H "Content-Type: application/json" \
      "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
      -d "$(jq -n --arg note "$OUTCOME_NOTE" --arg completedAt "$COMPLETED_AT" \
        '{status: "done", completedAt: $completedAt, hitl: false, note: $note}')" | jq .
  else
    curl -sf -X PATCH \
      -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
      -H "Content-Type: application/json" \
      "$SHIPWRIGHT_TASK_STORE_URL/tasks/$TASK_ID" \
      -d "{\"status\": \"done\", \"completedAt\": \"$COMPLETED_AT\", \"hitl\": false}" | jq .
  fi
fi
```

Print (include the `Outcome:` line only when `OUTCOME_NOTE` was given):
```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
✓ HITL TASK COMPLETE: {TASK_ID}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Task:        {TASK_TITLE}
Completed:   {COMPLETED_AT}
Outcome:     {OUTCOME_NOTE}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```
