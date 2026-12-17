# Plan: test-env-ergonomics

Home repo `app-vitals/shipwright`; also targets `app-vitals/agent`. Spec: `PRODUCT-SPEC.md`.

## Pass 1 — 2026-12-16 — specs 1

### Design
- **gitleaks (agent repo).** Add a pinned, checksum-verified gitleaks release to `runtime/Dockerfile` (same pattern as the CI `Secret scan` step in both repos). Base image, not account image: leak-scan, the pre-commit hook and `audit-extraction` all need it, and the account images (`vitals-os/image/coding`, built `FROM shipwright-agent`) inherit it. Update `docs/extending-the-agent-image.md` ("What the base image provides") — that is the single place the image contents are listed.
- **Unique scratch databases (shipwright).** `scripts/test-integration-env-lib.ts` derives names as `<base>_admin` / `<base>_ts`. Add a per-run id: `<base>_admin_<id>` / `<base>_ts_<id>`, `id` random, lowercase `[a-z0-9]`, still capped at 63 chars. The runner already creates with a plain `CREATE DATABASE`, drops on success, failure and SIGINT/SIGTERM, and never touches pre-existing databases, so the "trap" is the script's own cleanup; no shell wrapper. Unique names are the default (CI is a single run, so nothing changes there). A SIGKILL leaves databases behind: accepted, and the id-suffixed names make a manual sweep easy (documented).
- **Review-findings test.** `task-store/src/review-finding-read-service.integration.test.ts` `resetTables()` deletes `PullRequest` rows while rows from other files still reference them through three FK RESTRICT children (no `onDelete`): `PullRequestEvent`, `PrFinding` and `VerificationCheck` (`ReviewerOutcome`/`ReviewFinding` cascade, `CiCheckResult` is SetNull). Delete `pullRequestEvent`, `prFinding` and `verificationCheck` before `pullRequest`, or scope the deletes to this file's PR ids; audit sibling `resetTables` helpers for the same gap.
- **Docs, no duplication.** Canonical home is `docs/testing.md` "Running tests". Today `test:integration:env` is also described in `docs/platform/agent.md` (Testing), `docs/platform/admin-service.md` (Run and test) and `CLAUDE.md`. Extend `docs/testing.md` with a "Running DB-backed and browser tests locally" section (DATABASE_URL, scratch databases, parallel sessions, prerequisites such as gitleaks and Chromium, what skips and why) and turn the other places into one-line links to it. No new doc file.
- **Keep it fresh.** A content test over `docs/testing.md` that fails when a `test*` script in `package.json` / `Taskfile.yml` is not mentioned there, plus whatever path hints the docs-refresher needs so changes to the test scripts, Taskfile and `ci.yml` route to `docs/testing.md`.
- **Leak-scan gitleaks sweep (optional follow-up).** Extend `/shipwright:leak-scan` to also run gitleaks over transcripts when the binary exists, reporting rule, file, line and session id only, never a value; skipped with a notice when absent. `docs/leak-patrol.md` currently says "no gitleaks sweep"; update that line.

### Tasks
| Task | Repo | Depends on | Notes |
|---|---|---|---|
| test-env-ergonomics-1.1 | app-vitals/agent | — | gitleaks in base image |
| test-env-ergonomics-1.2 | app-vitals/shipwright | — | fix review-findings test reset |
| test-env-ergonomics-1.3 | app-vitals/shipwright | — | unique per-run scratch databases |
| test-env-ergonomics-2.1 | app-vitals/shipwright | 1.3 | one canonical local-testing doc, others link |
| test-env-ergonomics-2.2 | app-vitals/shipwright | 2.1 | drift guard + docs-refresher routing |
| test-env-ergonomics-3.1 | app-vitals/shipwright | 1.1 | leak-scan gitleaks sweep |

```
[START]
  ├─ 1.1 gitleaks in base image
  │     └─ 3.1 leak-scan gitleaks sweep
  ├─ 1.2 fix review-findings test reset
  └─ 1.3 unique scratch databases
        └─ 2.1 canonical testing doc
              └─ 2.2 drift guard
```

### Breaking Change Safety
All tasks are additive. 1.3 changes scratch database names, which nothing outside the script reads (`.github/workflows/ci.yml` and `Taskfile.yml` call the script, not the names). Safe to deploy standalone: yes for every task. The account image picks up 1.1 on the next base release (release-conductor); no vitals-os change needed.

### Decision Log
- Edge 3.1 → 1.1: plain edge, not `@released`; the sweep skips with a notice when gitleaks is absent, so ordering is not required for correctness.
- Unique names by default rather than a flag: CI runs once per database server, so behavior there is unchanged and local runs are safe without remembering a flag.
- No dev-task change: per the request, dev-task stays generic and finds commands in `docs/testing.md`.
- Not carried: image CVE scan / Trivy gate for the new binary is enforced by the agent repo's existing image-scan workflow.
