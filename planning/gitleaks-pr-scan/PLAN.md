# Plan: gitleaks-pr-scan

Close the gitleaks coverage gaps found while triaging the W49/W50 security-patrol findings. The patrol scans full history; CI and hooks only scan new commits, so a repo with no PR-range scan relies on a bypassable local hook (or nothing). One repo is the model: a local pre-commit hook plus a CI step that scans the PR commit range with the repo's own `.gitleaks.toml`, using a pinned, sha256-verified release binary and no third-party action.

## Current state (verified on main, 2026-12-23)

Across the five repos in scope, one has no local pre-commit hook, one has no CI secret scan, and one scans only the checked-out tree at HEAD rather than the PR commit range. The remaining two already have both layers. Per-repo detail lives in the task text.

## Design

Reuse the reference repo's step shape. Pinned `GITLEAKS_VERSION` 8.30.1 with `GITLEAKS_SHA256` 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb (linux x64), curl the release tarball, `sha256sum -c`, extract, then `gitleaks git --redact --no-banner --log-opts="$range" .` with the range = `PR_BASE_SHA..PR_HEAD_SHA` on pull_request, `PUSH_BEFORE_SHA..PUSH_SHA` on push (first push / null before-sha: `-1 $PUSH_SHA`). Findings are redacted in the log. Config: each repo uses its own `.gitleaks.toml` if present, otherwise the default ruleset plus its `.gitleaksignore`.

The range needs history: the checkout must use `fetch-depth: 0` (or fetch the base commit explicitly).

### Constraints that make each task less obvious than it looks

- **1.2 (this repo):** `ci.yml` change detection currently sets `app=true` for every PR (the bot-commit allowlist is empty), so the `ci` job runs on docs-only PRs today; the risk is only latent, if that allowlist is ever populated. The requirement that matters: whichever job runs the scan must be listed in the `gate` job's `needs` and must never be skippable, because `gate` treats `skipped` as green. Prefer a dedicated job without a `changes`-output `if:`, added to `gate.needs`. The `changes` job already checks out with `fetch-depth: 0`.
- **1.1 (repo B):** the repo's aggregate `CI` job lists its required jobs in `needs`. A new `secret-scan` job must be added to that list so it gates merge; otherwise it runs but blocks nothing.
- **1.3 (repo C):** the repo has no `package.json`, so there is no `prepare` script that enables hooks automatically. The hook lands in `.githooks/pre-commit` and enabling it (`git config core.hooksPath .githooks`) is a documented opt-in step. CI already covers PRs, so this is a local convenience.

## Tasks

| Task | Repo | Depends on | Model |
|---|---|---|---|
| gitleaks-pr-scan-1.1 | non-shipwright repo B (named in task text) | — | sonnet |
| gitleaks-pr-scan-1.2 | app-vitals/shipwright | — | sonnet |
| gitleaks-pr-scan-1.3 | non-shipwright repo C (named in task text) | — | haiku |

Repos B and C are generic labels; the mapping to actual repos lives in the task text of 1.1 and 1.3. The three are independent, one PR each; no dependency edges. Breaking change scan: none (additive CI checks and a local hook). Safe to deploy standalone: yes for each.

New checks will scan only new commits. Existing history findings are already handled by the allowlists/ignores merged this week, so the new scans should start green. A task that finds otherwise stops and reports instead of widening the ignore list.

## Out of scope

- Making the patrol read `.gitleaks.toml`/`.gitleaksignore` itself (not checked; would be a separate plan).
- Repos that already have both layers.
