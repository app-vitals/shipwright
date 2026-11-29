# Plan: planning-not-gitignored

Source: Dan, Slack 2026-11-29 — remove every reference to `planning/` being gitignored from the shipwright plugin (no replacement "not gitignored" text), and remove the `planning/` ignore entry from the shipwright and vitals-os repos.

## Pass 1 — 2026-11-29 — verbal spec

### Design
- Delete the gitignore rationale from `prd.md` and `plan-session.md`: the "commonly gitignored" sentences, the `-f` comment, and "never edit the repo's `.gitignore`".
- Staging becomes a plain `git add` of specific files (still never `-A`).
- The mechanical secret-scrub gate stays; its comment is reworded without the gitignore justification.
- Update `TESTING.md`, `docs/quickstart.md`, and the planning-documents design spec accordingly.
- Tests: drop the fixture `.gitignore` (`planning/`) and its assertions from both docs-pr integration tests; rewrite the two content-test assertions that pin `git add -f`.
- Remove the `planning/` block from `.gitignore` in shipwright and vitals-os. Existing local planning files are not committed; only new ones get tracked going forward.

### Tasks
| Task | Repo | Depends on | HITL |
|---|---|---|---|
| planning-not-gitignored-1.1 | app-vitals/shipwright | — | |
| planning-not-gitignored-1.2 | app-vitals/vitals-os | — | |

Both safe to deploy standalone: yes.

### Decision Log
- scrub gate: kept, reworded — Dan's decision pending, assumed.
- existing local planning/ contents: not committed — assumed.
