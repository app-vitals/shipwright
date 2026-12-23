# Plan: gitleaks-pr-scan

Close the gitleaks coverage gaps found while triaging the W49/W50 security-patrol findings. The patrol scans full history; CI and hooks only scan new commits, so a repo with no PR-range scan relies on a bypassable local hook (or nothing). The `agent` repo is the model: a local pre-commit hook plus a CI step that scans the PR commit range with the repo's own `.gitleaks.toml`, using a pinned, sha256-verified release binary and no third-party action.

## Current state (verified on main, 2026-12-23)

| Repo | Pre-commit hook | CI scan |
|---|---|---|
| agent | yes | PR/push commit-range scan, gitleaks 8.30.1 (`ci.yml`) — the reference |
| vitals-os | yes | `secret-scan.yml`, PR commit range |
| marketplace | **none** | `secret-scan.yml`, PR commit range |
| factorymode | yes (`.githooks/pre-commit`, enabled by the `prepare` script) | **none** |
| shipwright | yes | `ci.yml` "Secret scan" step: `gitleaks detect --no-git` at HEAD only, gitleaks 8.27.2 |

## Design

Reuse the agent repo's step shape. Pinned `GITLEAKS_VERSION` 8.30.1 with `GITLEAKS_SHA256` 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb (linux x64), curl the release tarball, `sha256sum -c`, extract, then `gitleaks git --redact --no-banner --log-opts="$range" .` with the range = `PR_BASE_SHA..PR_HEAD_SHA` on pull_request, `PUSH_BEFORE_SHA..PUSH_SHA` on push (first push / null before-sha: `-1 $PUSH_SHA`). Findings are redacted in the log. Config: shipwright uses its `.gitleaks.toml`; factorymode has none (default ruleset plus its `.gitleaksignore`).

The range needs history: the checkout must use `fetch-depth: 0` (or fetch the base commit explicitly).

### Constraints that make each task less obvious than it looks

- **shipwright:** the `ci` job that holds today's "Secret scan" step is gated by `needs.changes.outputs.app == 'true'`, so it is skipped on PRs that touch no app paths. A PR-range scan there would silently not run on docs-only or workflow-only PRs, which defeats the point. The scan must run on every pull_request and push, in a job that is a required check (verify with the branch-protection API; do not assume). The `changes` job already checks out with `fetch-depth: 0`.
- **factorymode:** the aggregate `CI` job lists `needs: [test, site, image]`. A new `secret-scan` job must be added to that list so it gates merge; otherwise it runs but blocks nothing.
- **marketplace:** no `package.json`, so there is no `prepare` script that enables hooks automatically. The hook lands in `.githooks/pre-commit` and enabling it (`git config core.hooksPath .githooks`) is a documented opt-in step. CI already covers PRs, so this is a local convenience.

## Tasks

| Task | Repo | Depends on | Model |
|---|---|---|---|
| gitleaks-pr-scan-1.1 | app-vitals/factorymode | — | sonnet |
| gitleaks-pr-scan-1.2 | app-vitals/shipwright | — | sonnet |
| gitleaks-pr-scan-1.3 | app-vitals/marketplace | — | haiku |

The three are independent, one PR each; no dependency edges. Breaking change scan: none (additive CI checks and a local hook). Safe to deploy standalone: yes for each.

New checks will scan only new commits. Existing history findings are already handled by the allowlists/ignores merged this week (agent#956, marketplace#273, shipwright#6836, factorymode#356), so the new scans should start green. A task that finds otherwise stops and reports instead of widening the ignore list.

## Out of scope

- Making the patrol read `.gitleaks.toml`/`.gitleaksignore` itself (not checked; would be a separate plan).
- agent and vitals-os already have both layers.
