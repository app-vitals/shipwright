---
name: security-fix
description: Read open security PatrolFindings from the task store (required --repo) and route each rule group auto / review / plan as task-store tasks, one task per rule; credential rotation/revocation findings keep hitl true and go through {% cmd shipwright:hitl %}. Requires security-scan to have run first.
---

# Security Fix

Read the repo's open security `PatrolFinding`s from the task store and queue focused,
human-reviewable tasks for `PR-worthy` findings. Each task fixes one rule — no bundled
concerns. Findings are never turned into direct PRs, and the scan-to-fix hand-off is the store:
this skill reads no report file and writes no finding to any repo path.

**Prerequisites:** Run `/security-scan --repo org/repo` first so open PatrolFindings exist.

> **Task store setup:** If `SHIPWRIGHT_TASK_STORE_URL` or `SHIPWRIGHT_TASK_STORE_TOKEN` is
> missing, invoke `{% cmd shipwright:task-store %}` for setup instructions.

## Patrol contract

- **Goal:** `security-patrol`: no open secrets, vulnerabilities or posture gaps.
- **Scan:** `security-scan`. Changes no code.
- **Fix:** `security-fix` queues routed tasks.
- **Ratchet metric:** None.
- **Readiness check:** e.g. `no-critical-security-findings`, `no-high-security-finding-stale`.
- **Suppressions:** Step 3.5 re-checks `.shipwright/suppressions.yml` before queueing.

---

## Setup: Parse Arguments

- `--repo org/repo` — **required**. If missing or not `org/repo`, print and stop:
  ```
  Usage: /security-fix --repo org/repo [--cron ID] [--dry-run] [--rule {id}]
  Error: --repo is required.
  ```
- `--cron ID` — the system-cron id the scheduler passes (default `security-patrol`);
  used as `CRON_ID` for reads, `originRef` and the recorded run.
- `--dry-run` — print what would be routed without writing tasks, findings or a run
- `--rule {id}` — route only findings of one rule (e.g. `--rule osv-cve`)

Set `REPO` to the `--repo` value and derive `repo-slug`: the last path segment, lowercased
(`app-vitals/shipwright` → `shipwright`). `cd` into the repo's local clone before Step 1 so
verification, suppressions and `git rev-parse HEAD` run against `--repo`. Queueing is the only
mode — no PR mode.

---

## Step 1: Load Open Findings from the Store

```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings?cronId=$CRON_ID&repo={url-encoded-repo}&status=open&limit=200" | jq '.findings'
```

Page with `nextCursor` until exhausted. If none are returned, print
`No open security findings for {repo}. Run /security-scan --repo {repo} first.` and stop.
Each finding's `fingerprint` is `security-{rule}-{repo-slug}-{YYYY-Www}` and its `detail` holds
`rule`, `tier`, `severity`, `count` and the `findings` list (`file`, `line`, `description`).

---

## Step 2: Rule Classification Table

The rules below are a fixed, closed set defined by `security-scan`. This table is the single
source of truth for classification. **Route** maps today's HITL column onto the three finding
routes (see `{% cmd shipwright:task-store %}` "Finding routing"): `auto` = `kind: dev`, `pending`,
`hitl: false`; `review` = `kind: dev`, created `blocked`, `blockedReason: "needs-review: <question>"` and `reasonCode: "needs_review"`,
never `hitl: true`; `plan` = `kind: prd`, `hitl: true`. `credential` is the one human-only
exception.

| rule | PR-worthy | HITL (was) | Route | requires-credential-action | rationale / fix guidance |
|---|---|---|---|---|---|
| `gitleaks-secret` | true | always | credential | true | A secret ever committed to git history is compromised — code alone can't un-compromise it. Human must rotate/revoke the credential at its source before any code cleanup matters. |
| `hardcoded-credential` | true | always | credential | true | Same reasoning as gitleaks-secret — a live credential value found in code (Tier 2 LLM check) needs rotation, not just removal. |
| `osv-cve` | true | never | auto | false | Mechanical dependency-lockfile bump to the patched version. If no patched version exists, route review instead. |
| `grype-cve` | true | never | auto | false | Mechanical base-image/dependency bump to the patched version. |
| `image-cve` | true | per-finding | auto, review or plan | false | A published image ships a package with a fixed CVE; only Critical results are filed (Step 3). Fix: take the fixed version in the Dockerfile or lockfile that builds the image, and republish it. `auto` only when the upgrade changes no behavior (Step 4). |
| `zizmor-lint` | true | never | auto | false | Mostly mechanical — SHA-pin unpinned GitHub Actions; for other zizmor findings in the group that aren't simple pinning fixes, fix if straightforward, else note as a follow-up in the PR body. |
| `secret-weak-compare` | true | never | auto | false | Mechanical — swap a non-constant-time comparison for `crypto.timingSafeEqual` or equivalent. |
| `secret-in-log` | true | per-finding | review or plan | false | A secret reaches a log call. Fix: log an id, a length or a redacted form. Ask in `blockedReason` whether the logged value has to be rotated: logs may already hold it. |
| `authorization-gap` | true | per-finding | review or plan | false | An action reachable without the access rule another caller applies, or two copies of the rule that disagree. Fix: move the rule into the service or one shared guard, so every caller gets it. `plan` when several callers move. |
| `credential-outside-client` | true | per-finding | review or plan | false | Code attaches a credential itself although a client for that service exists. Fix: call the existing client. |
| `over-broad-grant` | true | per-finding | review or plan | false | A token, role or workflow permission covers more than its use needs. Fix: narrow it to the calls that use it; a person confirms nothing else depends on it. |
| `webhook-unverified` | true | always | review or plan | false | A webhook handler acts on a payload before checking its signature. Fix: verify over the raw body first. A person has to supply the shared secret's name and header. |
| `injection-risk` | true | per-finding | review or plan | false | Outside input reaches a query, command or evaluator unescaped. Fix: parameterize, or avoid the shell or evaluator. |
| `untrusted-text-in-prompt` | true | per-finding | review or plan | false | Outside text enters a prompt without being marked as data. Fix: delimit it as data. |
| `workflow-job-timeout` | true | never | auto | false | Mechanical — add a job-level `timeout-minutes`; the `workflow_job_timeout` entry in `references/principles.yml` (relative to the plugin root) gives the values. |
| `question-*` | true | per-finding | review or plan | false | A confirmed problem from a security entry the project added in `.shipwright/security-principles.yml`. The entry says what is wrong; ask how to fix it. |
| `authz-missing-check` | true | per-finding | auto, review or plan | false | Security-sensitive judgment call, not a credential issue — some routes are intentionally public. Per Step 4. |
| `access-control-undeclared-route` | true | per-finding | review or plan | false | Contract-driven access-control review (catalog class `access-control-gap`): a route neither covered by the declared auth model nor listed in `auth.public_routes`. Model-judged, so never `auto`. Fix options come from the catalog: `add-missing-check` (review), `declare-public` with a reason in the contract (review — intent must be confirmed), or `central-middleware` (plan, when the fix spans many routes). |
| `access-control-sweep-missing` | true | per-finding | review or plan | false | A route module not covered by any of the contract's `auth.sweep_tests`. Fix by adding the module to the sweep test (review), or by adopting a sweep test where none exists (plan). |
| `access-control-custom-rule` | true | per-finding | review or plan | false | A violation of a contract `customRulePrompts` rule, found by free-text review. Always `review` (state the rule in `blockedReason`); `plan` only when the fix crosses boundaries. |
| `posture-security-contract-missing` | true | never | review | false | No `.shipwright/security.yml`. Drafting a contract needs a human to confirm the auth model, so never `auto`. Fix: add a contract per `references/security-contract-schema.md` (relative to the plugin root). |
| `posture-security-contract-incomplete` | true | never | review | false | A valid contract lacks a section a check depends on (for example `auth.public_routes`), which limits the access-control review. State which section is missing in `blockedReason`. |
| `posture-sast-scan-missing` | true | never | review | false | CI runs no recognised SAST tool or uploads no named SARIF artifact. Choosing the tool is a judgment call, so never `auto`. |
| `posture-sast-scan-stale` | true | never | auto | false | The SAST workflow is failing or has stopped succeeding. Agent task: diagnose the failed or missing run and fix the workflow (6.3). A person is needed only when the fix needs access or a secret. |
| `sast-finding` | true | per-finding | auto, review or plan | false | A SAST result mapped to a catalog class (`sast-mapped`, or `sast-unmapped` when no mapping exists). The finding records only the class (the bracketed `[<class id>]` suffix), not a fix option, so route by the class's options in `references/security-class-catalog.yml`: `auto` only when every fix option of that class has catalog `route: auto`; `review` whenever the class has any non-auto option or no catalog options (`sast-unmapped`); `plan` when the fix spans many files. |
| `posture-security-md-missing` | true | never | auto | false | Mechanical — add a `SECURITY.md` from a standard template (reporting process + supported versions), or add the missing sections to an existing one. The template must include `## Security model` (trust boundaries, authentication, where secrets live, allowed egress, threat assumptions) and `## Not vulnerabilities` (explicit non-bugs, pointing at `.shipwright/suppressions.yml`). Describe boundaries only: never write internal hostnames or credential locations into `SECURITY.md`, especially in public repos. |
| `posture-cve-scan-missing` | true | never | auto | false | Mechanical — queue one task per repo to add `.github/workflows/dependency-scan.yml` from `references/dependency-scan-workflow-template.md` (relative to the plugin root); the task's fix guidance points the implementer at that template reference. When a scheduled CI job already scans the dependencies, do not add a second scanner: queue the Step 4.5 task instead. |
| `posture-cve-scan-stale` | true | never | auto | false | The dependency scan workflow is failing or has stopped succeeding. Agent task: diagnose the failed or missing run and fix the workflow (6.3). A person is needed only when the fix needs access or a secret. |
| `posture-image-scan-stale` | true | never | auto | false | The image scan workflow is failing or has stopped succeeding. Agent task: diagnose the failed or missing run and fix the workflow (6.3). A person is needed only when the fix needs access or a secret. |
| `posture-sbom-missing` | false | n/a | none | false | Not filed — SBOM generation is a CI/tooling decision, not a single mechanical code fix. Left for manual triage. |
| `posture-branch-protection-missing` | false | n/a | none | false | Not filed — a GitHub repo settings change, not a code PR. Left for manual triage. |
| `posture-codeowners-missing` | true | always | plan | false | No CODEOWNERS file. Choosing owners is a design choice that changes who approves what, so a person decides; never `auto`. Fix: add `.github/CODEOWNERS`. Propose owners from who has been committing to and reviewing each area (read recent history and merged PRs), and write `Recommendation: <paths and owner handles or teams> because <what the history shows>.` as a proposal the person confirms. Say that it is only enforced when branch protection is set to require code owner review. Never put an email address in the task. |

`PR-worthy: false` rules are **never** queued — Step 3 filters them out.

**Never-auto rule.** Any finding that today's criteria would send to a human (`HITL: always`,
or a `HITL: per-finding` group that is ambiguous, cross-boundary, precedent-free, or that
fails pre-filing verification) must never become `auto`: credential findings stay
`hitl: true` via `{% cmd shipwright:hitl %}`; the others become `review` or `plan`. Do not hardcode a
duplicate copy of this table elsewhere.

---

## Step 3: Filter and Group Findings

1. Each open finding already is one rule group (its fingerprint is the group key and is reused
   unchanged as the task id). Skip findings whose `taskId` is already set.
2. Filter to rules with `PR-worthy: true` in the Step 2 table.
3. If `--rule` was passed, keep only that rule; if none match print
   "No open findings for rule `{rule_id}`. Nothing to queue." and stop.
4. Sort critical → high → medium → low. If several open findings share a rule (a held finding
   from an earlier week), keep only the newest week's.
5. If nothing survives, print `No PR-worthy findings to queue.` (posture-sbom-missing and
   posture-branch-protection-missing are left for manual triage) and stop.
6. Run each survivor through `references/pre-filing-verification.md` (relative to the plugin
   root) — the store finding is a snapshot that may be stale. Drop findings whose file/line no
   longer exists or whose gap is already fixed (Items 1–2); a finding that cannot be confirmed
   by a literal check routes `review`, never `auto` (Item 3); Item 4 (id/branch collisions) is
   covered by Step 6.1 dedup.

### `image-cve` results: Critical only, checked against the Dockerfile

Apply this to an `image-cve` group before the Step 3 item 6 verification.

- **Critical only.** Keep the entries with `severity: critical`. Leave the others out of the task's
  findings list and `{count}`. A group with no Critical result files no task and is not marked
  resolved: it stays `open` with no `taskId`, counts towards `skipped`, and prints
  `Skipping image-cve — no Critical result`.
- **Older records.** When the entries carry no per-result `severity`, do not guess which are
  Critical. If `detail.severity` is `critical`, file the group with every entry and route `review`,
  never `auto`, asking which results are Critical; otherwise skip it as above.
- **Verification.** The `file` is an image name, not a repo path, so never drop a result because no
  such file exists. Run item 6 against the Dockerfile that builds that image (find it through the
  publish workflow) and the lockfiles it installs from. Drop a result only when those already pin
  the fixed version or later. When you cannot identify the Dockerfile, keep the result and route
  `review`.

---

### Stale-scan groups: run the check again

For `posture-image-scan-stale`, `posture-cve-scan-stale` and `posture-sast-scan-stale`, item 6 is a
re-run of security-scan's
[Workflow staleness check](../security-scan/SKILL.md#workflow-staleness-check) on the workflow named
in the finding's `file` (its two `gh run list` calls, then `scripts/workflow-staleness.ts`), writing
the listings to a temp dir outside the repo. That is a literal check:

- `stale` → keep the group, with the script's current `reason` as the finding description.
- `fresh` → drop it: the gap is already fixed.
- `unknown` → drop it for this run and print `Skipping {rule} — {reason}`. A run that could not be
  read, including an unresolved default branch, files nothing; the finding stays `open` with no
  `taskId`.

---

## Step 3.5: Re-check Suppressions (defense in depth)

`security-scan` already drops suppressed findings, but a store finding recorded before a
suppression landed can still list them. Before dedup, re-check every surviving
finding against `.shipwright/suppressions.yml` in the **repo being fixed** (schema:
`references/suppressions-schema.md`) so a stale finding cannot refile it.

1. **Build candidates** for `osv-cve`, `grype-cve`, `image-cve` (`image-cve` uses `rule: grype`), `posture-*`, `access-control-*`, `sast-finding` and security-question findings (`secret-weak-compare` to `workflow-job-timeout` and `question-*` in the Step 2 table) only, parsing the
   match key from the finding description (never a line number): `{rule: "osv"|"grype", cve,
   package, aliases}` (description shape `<id> (<alias>, ...) <package>@<version> (fixed in ...)`:
   the first id is `cve`, the parenthesised ids are `aliases`; a description without the
   parentheses has no `aliases` and matches on its single id) `{rule: "posture", path}`, or `{rule: "contract", class, path}` (`class` is the bracketed suffix of a `sast-finding` description (class id) or of a security-question description (entry id), or `access-control-gap` for `access-control-*`; `path` is the finding's `file`; never the line). Other rules have no suppression schema and pass
   through unchanged.
2. **Filter** with the shared script, from the repo being fixed:
   ```bash
   bun "{% plugin_root %}/scripts/suppressions.ts" --filter .shipwright/suppressions.yml candidates.json
   ```
   A missing file is valid (nothing suppressed). A non-zero exit means the file is invalid —
   print the error and treat it as "no suppressions applied"; never abort. `expired` entries do
   not suppress.
3. **Skip each `suppressed` finding** — remove it before dedup and task-building, and print:
   `Skipping {rule} — suppressed in .shipwright/suppressions.yml ({status}: {reason})`
   This message is distinct from the "task already active" and "recently closed" messages in
   6.1. If a rule group is left empty, drop the group; if no groups remain, print the Step 3
   "No PR-worthy findings" message and stop.
4. **`status: met` entries** are not handled by `--filter`: they count only while their CI job
   passes. For `posture-cve-scan-missing`, check them with
   ```bash
   bun "{% plugin_root %}/scripts/dependency-scan-proof.ts" --repo "$REPO" --root "$PWD"
   ```
   On `waived` or `unknown`, drop the group and print `Skipping {rule} — {reason}`. On `none`,
   `report` or a non-zero exit, keep it; Step 4.5 decides its task.

---

## Step 3.6: Judge Test-Code Results

A result is one entry in a finding's `detail.findings` list. For every rule, judge each result
that points at a file in test code (tests, fixtures, end-to-end suites) before it counts towards
a task (for `image-cve`, whose `file` is an image name, judge the Dockerfile that builds it). Read the code and use judgment, not a fixed path list. Results outside test code are
handled as before.

File a test-code result only when there is a real risk, for example:

- a real-looking credential (an obvious fake placeholder is not one);
- a helper that also ships;
- CI code that can reach secrets.

When unsure, keep it.

- Leave each skipped result out of the task's findings list and `{count}`; a group with other
  results still files with those. Do not rewrite the stored PatrolFinding.
- A finding whose results are all skipped files no task and is not marked resolved: it stays
  `open` with no `taskId`, so a later run judges it again. It counts towards `skipped`; a partly
  skipped group does not.
- Report skipped results, one line per rule and reason (never quote a credential value):
  `Skipped (test code): {rule} — {file}:{line}[, {file}:{line}] — {reason}`
- If no groups remain, print those lines and `No PR-worthy findings to queue.` and stop.

---

## Step 3.7: Judge Each Group (patrol task standard)

Follow `references/patrol-task-standard.md` (relative to the plugin root) for every task this skill
files, including review, plan, credential and Step 4.5 tasks. Read the code behind each surviving
result and give it a verdict (`real debt`, `false alarm` or `rule weakness`) with evidence and
risk. A result Step 3 drops as gone or already fixed stays dropped. A test-code result Step 3.6
skips is not filed as a false alarm either: it follows Step 3.6.

Before filing:

- **List the callers** before removing or tightening anything (`over-broad-grant`,
  `authorization-gap`, a stricter input check). Put the list in `Evidence:` and add an acceptance
  criterion that re-checks it and records the result in the PR.
- **Add the repo pattern rules** that apply to the task's files to `acceptanceCriteria`, worded as
  the standard says.

### False alarms and weak rules

A group with a `false alarm` or `rule weakness` is filed for a person, never `auto`: route `review`,
or `plan` when the change itself needs planning. Credential groups stay on the credential route.
The description gives the evidence and the exact proposed entry or rule change.

It is still one task per rule (the task id is the rule's fingerprint). When a group mixes real debt
with either of the others, the one task carries both: a Verdict / Evidence / Risk block per verdict,
each naming its findings, acceptance criteria for the fixes and the exemptions, and it is routed for
a person.

For a rule Step 3.5 has match keys for, propose this entry for `.shipwright/suppressions.yml`, one
per match key, filled in (schema: `references/suppressions-schema.md`), and say why it exempts the
finding:

```yaml
suppressions:
  - rule: {osv | grype | posture | contract}
    match: { {the Step 3.5 match key fields} }
    status: {false_positive | accepted_risk}  # contract takes accepted_risk only
    reason: {why this is not a problem, or why the risk is accepted}
    addedBy: {the person who approves}
    date: {YYYY-MM-DD}
    expires: {date + 90 days}  # accepted_risk only; omit for false_positive
```

The other rules have no suppression entry. Say so, and name what would stop it being filed again:

- `gitleaks-secret`: the SHA-256 of the value in `.betterleaksignore` (`hitl` Step 6a prints it).
- `zizmor-lint`: an `ignore` entry in `.github/zizmor.yml`.
- `hardcoded-credential`: nothing exempts it; the flagged value has to leave the code.
- `authz-missing-check`: an intentionally public route declared in `auth.public_routes` of
  `.shipwright/security.yml`, with the reason.

Closing the task is not an exemption.

---

## Step 4: Route Each Group

Decide the route per group using the Step 2 table:

- **credential** (`gitleaks-secret`, `hardcoded-credential`) → `hitl: true`, `kind: dev`, with a
  `## Human steps` section (6.4). Never auto-remediated: a committed or hardcoded credential is
  compromised the moment it exists, and only rotating or revoking it at its issuing source can
  fix that.
- **auto** → the rule's Step 2 **Route** is `auto` (the `HITL: never` rows whose Route is
  `auto` — never the `HITL: never` rows routed `review`), an `authz-missing-check` group with a
  **single, obvious, canonical fix shape** and existing precedent in the same repo (unless the
  minimum below raises it because the fix changes who can reach a route), or a
  `sast-finding` whose class has only `auto` fix options in the catalog.
- **`image-cve`** → `auto` only when reading the Dockerfile and lockfiles confirms the upgrade
  changes no behavior: a rebuild, or a patch-level or base-image digest bump to the fixed version
  with no API, config or runtime change. `review` when that cannot be confirmed. `plan` when
  behavior changes, such as a major or minor runtime or base-image move. One task covers the group,
  so its most human route wins.
- **review** → `posture-security-contract-missing`, `posture-security-contract-incomplete` and
  `posture-sast-scan-missing` always (their Route is `review` even though HITL was `never`); a
  `sast-finding` whose class has any non-auto fix option or no catalog options; and
  `authz-missing-check`, `access-control-undeclared-route`,
  `access-control-sweep-missing`, `access-control-custom-rule`, every security-question rule the Step 2
  table routes `review or plan` (or any group failing pre-filing verification) where
  intent is unclear (public vs authenticated), there is no precedent, or you are unsure. State the
  specific question and your recommendation in `blockedReason`
  (`needs-review: <question> Recommendation: <what> because <why>.`), with `reasonCode` `needs_review`.
- **plan** → `posture-codeowners-missing` always, and any group whose fix is bigger than one task: it would cross repo or service boundaries or
  needs a design decision first. `kind: prd`, `hitl: true`, description = draft problem
  statement plus the findings.

**The table route is a minimum.** After the bullets above, raise a group to `plan` when its fix
involves any of: more than one task; a design choice; a change to access or behavior (adding an
authorization or signature check, narrowing a grant, rejecting input that was accepted); or a new
blocking check. Adding a test needs no person. You may raise a route and never lower it; credential
groups keep the credential route.

Default toward `review` (or `plan` if large) when genuinely unsure — never toward `auto`.

**Worked example:** Two `authz-missing-check` findings from the same scan. The first flags
`src/routes/admin-users.ts:41`, a route with no auth check at all; there's no existing
"require-admin" middleware or equivalent pattern anywhere else in the codebase to model the
fix on, and it's genuinely unclear whether this route was meant to be public or just never
had auth wired up — a judgment call. Per the criterion above, this finding is `hitl: true`:
no clear precedent, ambiguous intent. Contrast that with a second finding at
`src/routes/billing-export.ts:19`, where the file already imports `requireAuth()` and uses
it on every other route in the same file except this one — the fix is a single, obvious,
mechanical addition of the same middleware call already used throughout the file. The shape is
clear, but adding it changes who can reach the route, so both findings go to a person: `plan`,
with that fix as the recommendation for the second.

---

## Step 4.5: A Scheduled Scanning Job Already Exists (`posture-cve-scan-missing` only)

Before queueing the add-the-workflow task, read `.github/workflows/`. A job is suitable when its
workflow has a `schedule` trigger and the job runs a vulnerability scanner over the repo's
dependencies (for example `osv-scanner`, `npm audit`, `govulncheck`, `pip-audit`, `cargo audit`).
Renovate and Dependabot do not count, and neither does a job that runs only on pull requests.

For each suitable job, check it and get the entry from the script (`--reason` is one line saying
how the job scans the dependencies):

```bash
bun "{% plugin_root %}/scripts/dependency-scan-proof.ts" --repo "$REPO" --root "$PWD" \
  --workflow ".github/workflows/{file}" --job "{job-id}" --reason "{how}"
```

Exit 0 prints a `suppressions:` entry: the proof holds. Exit 3 means CI status could not be read, so
the job is neither accepted nor refused. Any other exit refuses the job. Print why for both.

- **A job is accepted:** queue the same task id, but propose the entry instead of a second scanner.
  Route `review`: `kind: dev`, `status: blocked`, `hitl: false`,
  `blockedReason: "needs-review: Does job {job-id} in {workflow} scan all of this repo's dependencies? If so, unblock to propose it as a met entry. Recommendation: unblock because {how the job scans the dependencies}, so a second scanner would duplicate it."`,
  `reasonCode: "needs_review"`.
  If your reading of the job shows it misses dependencies, recommend adding the workflow instead and
  say which it misses.
  Title: `Security fix: record the CI job that scans dependencies`. The description names the job and
  what it scans, and says to add exactly the printed entry under `suppressions:` in
  `.shipwright/suppressions.yml`, to change nothing else, and that a person approves it by merging
  the PR. It also says: do not merge until every agent and CI job that reads the file runs a plugin
  version that accepts this entry, because older versions reject the whole file. Above the
  `Rule: posture-cve-scan-missing | ...` trailer of 6.3, which it keeps, it carries
  `Verdict: false alarm`, `Evidence:` (the workflow file and line, and what the job and the script
  showed) and `Risk:` (dependencies the job does not read go unscanned; a second scanner
  duplicates alerts). Its `acceptanceCriteria`: the file gains exactly that entry and nothing else
  changes; it passes `suppressions.ts`; `Test decision: no test changes, only a config entry`.
  `complexity: 1`, `model: haiku`.
- **No job is accepted and any check exited 3:** drop the group for this run and print
  `Skipping {rule} — {the script's error}`. Queue neither task: the job may already cover the scan, and
  the next run checks it again.
- **Every job is refused, or there is none:** queue the add-the-workflow task from the Step 2 table. If Step 3.5
  returned `report` (an existing `met` entry no longer holds), route it `review` instead (`reasonCode` `needs_review`) and ask in
  `blockedReason` whether to repair that job or add the workflow, quoting the script's `reason`, then
  `Recommendation: {repair the job | add the workflow} because {why}.`

Under `--dry-run`, run these checks too and show which task would be queued.

---

## Step 5: Dry-Run Output (if --dry-run)

Print, then stop without writing tasks, findings or a run:

```
SECURITY FIX — DRY RUN ({repo})
Would route {N} tasks:
  1. security-{rule}-{repo-slug}-{YYYY-Www}  [auto | review | plan | credential]  {rule} ({severity}, {count} instances)
{Step 3.6 lines, if any: "Skipped (test code): {rule} — {file}:{line} — {reason}"}
No tasks written. Re-run without --dry-run to queue.
```

The open-task cap is applied only on a real run, so a preview lists every candidate.

---

## Step 6: Queue Tasks

Take at most 10 groups per run (highest severity first) and note the limit if more remain;
critical and high groups are never cut by this limit.

### 6.1 Dedup Check

Query active and recently-closed tasks for the repo (URL-encode `REPO`):

Run (URL-encoded repo, e.g. `app-vitals%2Fshipwright`). `state=open` returns every open task
(`pending`, `in_progress`, `pr_open`, `approved` and `blocked`), so a task awaiting review or
merge still counts as active:
```bash
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?state=open&repo={url-encoded-repo}&limit=1000" | jq .
```

**Pagination guard — do not silently proceed with a partial result set.** Check the response's
`nextCursor`: if it is a string, re-run the same query with `&cursor=<nextCursor>` (opaque;
never parse or build one) and merge the `.tasks` arrays until `nextCursor` is `null`. Never
build the "already active" set from an incomplete page set.

The `&repo=` filter scopes dedup to tasks for the repo currently being scanned — without it, a
rule active for one repo would incorrectly block or interfere with dedup for a different repo.

Then run a second query for recently-closed `status=done` tasks, so a finding a human already
triaged (e.g. a HITL task closed as a false positive, with no code change because there was
nothing to fix) doesn't get silently re-filed the next time the same pattern is still
detectable — this is a coarse, rule-level check, the same granularity as the open-task
dedup above, not finding-level. Compute `updatedSince` as 14 days ago in ISO 8601
(`date -u`), then run:
```bash
UPDATED_SINCE=$(date -u -d '14 days ago' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v-14d +%Y-%m-%dT%H:%M:%SZ)
curl -sf -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" \
  "$SHIPWRIGHT_TASK_STORE_URL/tasks?status=done&repo={url-encoded-repo}&updatedSince=$UPDATED_SINCE" | jq '.tasks'
```
The 14-day window is long enough to span two full weeks of daily security-patrol runs, but
short enough that a genuinely-regressed finding from months ago still gets re-filed rather than
silently suppressed forever.

Parse both sets of `.tasks` arrays. From the open-task results, collect tasks where:
- `source == "shipwright"`, OR
- `title` starts with `"Security fix:"`

Extract the rule IDs from these tasks by parsing the `id` field (format:
`security-{rule}-{repo-slug}-{YYYY-Www}`) or from the `branch` field (format:
`fix/security-{rule}-{repo-slug}-{yyyy-www}`). Build a set of "already active" rule IDs.

From the `status=done` results (already filtered to the last 14 days by `updatedSince`), apply
the same `source`/`title` filter and rule-ID extraction to build a separate "recently closed"
set — keyed by rule ID, each entry keeping the done task's `completedAt` (or `updatedAt` if
`completedAt` is absent) and an outcome string for use in the skip message below. Resolve the
outcome as the first of these that is a non-empty string: the done task's `note` (the field
`{% cmd shipwright:hitl %}` Step 6 optionally sets from the human's close-out summary — the primary
path for the PR's motivating HITL-false-positive case), then its `blockedReason` (set by other
close paths, even though it's not typically paired with `status: "done"`), then the literal
`"resolved"` if neither is present.

For each rule group:
- If its `rule` is in the "already active" set, skip it. Print:
  `Skipping {rule} — task already active`.
- Else if its `rule` is in the "recently closed" set, skip it. Print:
  `Skipping {rule} — closed {date} as {outcome}, still within 14-day dedup window`
  (`{date}` is the done task's `completedAt`/`updatedAt`, `{outcome}` is the resolved outcome
  string above) — distinctly worded from the "already active" message above so operators can
  tell an active in-flight task from a recently-closed one at a glance in run output.

### 6.2 Build Task JSON

```json
{
  "id": "security-{rule}-{repo-slug}-{YYYY-Www}",
  "title": "Security fix: {rule description}",
  "source": "security-fix",
  "originKind": "cron",
  "originRef": "<CRON_ID>",
  "repo": "<REPO>",
  "kind": "dev | prd",
  "branch": "fix/{task-id-lowercased}",
  "layer": "Shared",
  "priority": "low",
  "status": "pending | blocked",
  "blockedReason": "needs-review: <question> Recommendation: <what> because <why>.  (review route only)",
  "reasonCode": "needs_review (review route only)",
  "hitl": false,
  "capSeverity": "<detail.severity: critical | high | medium | low>",
  "acceptanceCriteria": [
    "<specific, testable outcome>",
    "Test decision: <layers affected; tests added; tests retired and why, or why none change>"
  ],
  "complexity": 3,
  "model": "haiku | sonnet | opus",
  "description": "<see 6.3 / 6.4>"
}
```

Every route carries `acceptanceCriteria`, `complexity` (a JSON number) and `model`, plan and
credential tasks included. Score them with the
[plan-session table](../plan-session/SKILL.md#complexity-and-model-scoring).

Route shapes: auto = `kind: dev`, `status: pending`, `hitl: false`; review = `kind: dev`,
`status: blocked`, `blockedReason` set, `reasonCode: needs_review`, `hitl: false` (a human unblocks with
`POST /tasks/{id}/unblock`); plan = `kind: prd`, `status: pending`, `hitl: true` (no branch);
credential = `kind: dev`, `status: pending`, `hitl: true`. Omit `blockedReason` and `reasonCode` unless review.
The id is the finding's fingerprint, reused unchanged. `short-description`: lowercase, hyphens,
max 5 words.

### 6.3 Description — auto, review and plan tasks

```
Security patrol finding: {rule} — {rule description} ({severity}, tier {tier})

Findings ({count} total):
- {file}:{line} — {finding_description}
{First 20 only; append "(+N more — see the PatrolFinding {fingerprint} in the task store)"}

Fix guidance: {rule's fix guidance from the Step 2 table}

Verdict: real debt | false alarm | rule weakness
Evidence: {what was read or run, with file:line, and what it showed; callers when listed}
Risk: {what can go wrong if this is changed, and if it is left}
Recommendation: {what} because {why}.  (plan only; a review task has it in blockedReason)

Rule: {rule} | Severity: {severity} | Tier: {tier} | Route: {auto|review|plan}
```

For contract-driven findings (`access-control-*`, `sast-finding`, `posture-security-contract-*`,
`posture-sast-scan-missing`), the task description must also carry, per finding: the **evidence**
(file and route or rule id), and every catalog **fix option** with its route and a **Recommended**
marker on the one to take. For security-question findings, carry the evidence (file, line and
the path read), the entry id as the **class**, and the same `contract` suppression hint.
For `access-control-*` and `sast-finding` only, also carry the catalog
**class** id and add a `contract` suppression hint (`rule: contract`, `match: {class, path}`,
`status: accepted_risk` with `expires`; `false_positive` is rejected for this file-wide key) for
findings a human may accept as risk. `posture-security-contract-*` and `posture-sast-scan-missing`
have no catalog class and are matched under `rule: posture`, so their hint is `rule: posture`,
`match: {path}` — never `rule: contract`, which would never match and refile the finding each scan.

For `posture-image-scan-stale`, `posture-cve-scan-stale` and `posture-sast-scan-stale`, the
`Fix guidance:` line is this text, with the workflow path filled in:

> Diagnose the failed or missing run of {workflow} on the default branch (`gh run list`,
> `gh run view <id> --log-failed`; for a missing run, check the `schedule` trigger and whether the
> workflow is disabled), then fix the workflow. Name the cause in the PR.
> If the fix needs access or a secret you do not have (a repo or organization setting, a credential,
> re-enabling a disabled workflow), do not work around it: block this task with `status: blocked`,
> `blockedReason: "needs access: <what to grant or set> for {workflow}"` and
> `reasonCode: access_required`.

Their `acceptanceCriteria` are: the cause of the failed or missing run is stated in the PR with its
evidence; the workflow is changed so that cause no longer stops it, shown by a run on the PR branch
where the workflow can be dispatched; `Test decision: <as for any task>`.

For review, open with the question; for plan, open with a draft problem statement.

### 6.4 Description — credential-rotation tasks (`requires-credential-action: true`)

Filing the task with `hitl: true` plus a well-formed `## Human steps` block IS the routing
mechanism: `{% cmd shipwright:hitl %} {task-id}` finds and displays this section.

Never quote a secret value in any field; redact it if a `{finding_description}` holds one. The
`acceptanceCriteria` cover the outcome: the old value is revoked, no live system or tracked file
uses it, and the test decision (rotation happens outside the code, so name tests only for a code
change). For a `false alarm` they cover the Step 3.7 exemption instead.

```
Security patrol finding: {rule} — {rule description} ({severity}, tier {tier})

This finding is tagged requires-credential-action: true. A committed or hardcoded credential
is compromised the moment it exists in the codebase or its history — code changes alone
cannot undo that. This task is never auto-remediated by security-fix or dev-task; it is
routed to a human via {% cmd shipwright:hitl %}.

Findings ({count} total):
- {file}:{line} — {finding_description}
{Include ALL findings that survived filtering. If there are more than 20, include the first
20 and append: "(+N more — re-run /security-fix to see all)"}

Verdict: real debt | false alarm | rule weakness
Evidence: {what was read, with file:line, and what it showed; never the value}
Risk: {what can go wrong if the credential is rotated, and if it is left}
Recommendation: {what} because {why}.

## Human steps

1. Identify the exposed credential and its issuing service from the findings list above.
2. Rotate or revoke the credential at its source (the issuing service's dashboard/API) — this
   cannot be done via a code change alone.
3. Update any live systems or secret stores (env vars, secret manager entries, CI secrets)
   with the new value.
4. Remove or replace the hardcoded value in code (or confirm it's already removed), and open
   a follow-up PR if code changes remain.
5. Confirm no other references to the old credential remain — grep the codebase and check
   recent git history.

Pick this up via {% cmd shipwright:hitl %} {task-id}.

Rule: {rule} | Severity: {severity} | Tier: {tier} | HITL: true | requires-credential-action: true
```

### 6.5 Write, Append and Link Back

1. Write the task array to a temp file outside the repo (`TASKS="$(mktemp -d)/security-tasks.json"`).
2. **Apply the open-task cap.** The cron has a max-open-tasks number per repo; the shared script
   writes to `$SELECTED` the most severe tasks that fit the free slots. Critical and high findings
   are filed even when the cap is reached (the script reads `source` and `capSeverity`). No
   severity files a task that lacks a field of the standard:
   ```bash
   SELECTED="${TASKS%.json}-selected.json"
   bun "{% plugin_root %}/scripts/patrol-task-cap.ts" --cron "$CRON_ID" --repo "$REPO" \
     --tasks "$TASKS" --out "$SELECTED"
   ```
   The report on stdout has `filed`, `held`, `incomplete`, `existing` (ids already in the store), `heldCount`,
   `summary` and, when the cap could not be read, `error`. Print `summary` in this run's output.
   `incomplete` lists tasks not filed because they lack a field of the standard, named in `missing`.
   If `filed` is empty, skip the POST. On a non-zero exit, print stderr, file nothing and stop.
3. `POST $SHIPWRIGHT_TASK_STORE_URL/tasks/bulk` with `--data-binary @"$SELECTED"` (bearer auth,
   `Content-Type: application/json`); delete both temp files afterwards.
4. Set `taskId` back on a finding only for ids in `filed` (the batch keeps `detail`; status stays
   `open`). A finding whose task was held or `incomplete` keeps no `taskId`, so a later run files it:
   ```bash
   curl -sf -X POST -H "Authorization: Bearer $SHIPWRIGHT_TASK_STORE_TOKEN" -H "Content-Type: application/json" \
     "$SHIPWRIGHT_TASK_STORE_URL/patrol-findings/batch" \
     --data '{"cronId":"'"$CRON_ID"'","repo":"'"$REPO"'","findings":[{"fingerprint":"<fp>","status":"open","taskId":"<fp>"}]}'
   ```
5. Record one run with the routing counts of filed tasks and the number held back (the temp
   result file lives outside the repo):
   ```bash
   bun "{% plugin_root %}/scripts/cron-run-recorder.ts" record --cron "$CRON_ID" --repo "$REPO" \
     --commit "$(git rev-parse HEAD)" --result "$RESULT"
   ```
   `$RESULT` = `{"outcome":"ok","metrics":{"auto":N,"review":N,"plan":N,"credential":N,"skipped":N,"capped":N,"incomplete":N}}`
   (`capped` is `heldCount`; `incomplete` counts that list; `"no_op"` when nothing was routed, held
   or incomplete). Do not pass a legacy-import flag; the import belongs to
   `/security-scan`.

### 6.6 Print Summary

```
SECURITY FIX — {repo}: {A} auto, {R} review, {P} plan, {C} credential (hitl); {S} skipped, {H} held back
{The cap script's `summary` line}
{If any skipped: one line per rule — "Skipped (already active)", "Skipped (recently closed, within 14-day dedup window): {rule} — closed {date} as {outcome}", or "Skipped (suppressed in .shipwright/suppressions.yml): {rule} — {status}: {reason}".}
{Step 3.6 lines, if any: "Skipped (test code): {rule} — {file}:{line} — {reason}"}
Auto tasks run via the loop; review tasks wait for a human unblock; plan and credential tasks go to {% cmd shipwright:prd %} | {% cmd shipwright:plan-session %} and {% cmd shipwright:hitl %}.
```

Stop after printing.

---

## Error Handling

- **Store read fails** (Step 1 or 6.1 dedup): log and stop. Never queue without a dedup pass.
- **Bulk append fails**: log the response body and stop; re-running is idempotent because dedup
  skips already-queued rules and findings with a `taskId` are skipped.
- **Link-back or run record fails** after tasks were created: print the error and the created
  ids; do not re-create tasks.

---

## Constraints (Do Not Violate)

- **`--repo` is required** — no fallback to the current directory.
- **One task per rule** — never bundle multiple rule findings into one task.
- **Patrol task standard** — every task carries what Step 3.7 requires; a false alarm or weak rule
  goes to a person.
- **Store only** — findings are read from, and linked back to, the task store; no finding
  detail is written to any repo path, and no other local state is read or written.
- **Queue only** — never opens PRs and never leaves the base branch.
- **Three routes, one exception** — every queued finding is `auto`, `review` or `plan`.
  `requires-credential-action` findings (`gitleaks-secret`, `hardcoded-credential`) are the
  only `hitl: true` dev tasks, always carry `## Human steps`, and are never auto-remediated by
  `dev-task` or this skill.
- **Never auto a previously-human finding** — nothing today's criteria send to a human may
  become `auto`.
- **Repo-namespaced IDs, always** — `security-{rule}-{repo-slug}-{YYYY-Www}`, the finding's
  fingerprint, so same-week multi-repo runs never collide (the `entropy-fix` task-ID bug).
- **`PR-worthy: false` rules are never queued.**
- **No cascade** — only route what is in the store now; do not re-scan during a run.
- **No classification table changes** — this skill enforces the Step 2 table, it does not
  modify it.
