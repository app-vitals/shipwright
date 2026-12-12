# Plan: drop-additive-migration-guard

Home repo: app-vitals/shipwright. Also targets app-vitals/agent.

## Context

Shipwright's `admin/src/platform-migrations.unit.test.ts` (AGR-4.2) pins the platform package's Prisma migration history in two ways: every pre-swap migration is present byte-for-byte (sha256), and every other migration is run through an additive-only SQL check (`additiveViolations`). The platform bump to agent-* 3.6.0 (PR #6313) failed CI on that second check: migration `20261212000000_add_account_registry_image` adds a nullable `Agent.imageId` column, two new tables and foreign keys, and the check only accepts a foreign key on a table the same migration creates.

The agent repo already gates every Prisma migration with squawk in its required CI (`scripts/check-breaking-change.ts`, `SQUAWK_BREAKING_RULES`; breaking = drops, renames, type changes, NOT NULL / required / unique additions). Squawk reports only lock and style warnings for this migration, none of which the gate consults. The Shipwright check duplicates that gate downstream, has needed hand-edited exemptions (#5801, #5954, #6193) and now blocks bumps on safe migrations.

One gap: the agent gate does not look at data-changing statements (`UPDATE`, `DELETE`, `TRUNCATE`), which the Shipwright check did reject.

## Design

**Business logic / DB:** none.

**Shipwright (task 1.1):** in `admin/src/platform-migrations.unit.test.ts` delete `additiveViolations`, `REVIEWED_REMOVALS` (used only by the additive test), the "platform additions are additive" test, the "additive check rejects destructive and unsafe migrations" test and the foreign-key / referential-action tests of `additiveViolations`. Keep `PRE_SWAP`, the sha256 pin, the derived `additions` (shipped minus PRE_SWAP) and the sorted/unique test. Rewrite the file header and the doc comment so they say the additive guarantee is owned by the agent repo's squawk gate. Update the one-line description in `docs/agent-key-files.md`. `docs/platform/admin-service.md` is a snapshot regenerated from the agent repo on each bump and is not edited here.

**Agent (task 2.1):** in `scripts/check-breaking-change.ts` add a direct check beside `UNIQUE_INDEX_RULE` (squawk does not report these): a migration containing `UPDATE`, `DELETE` or `TRUNCATE` is classified breaking, except an unconditional `UPDATE "T" SET "new" = "other"` backfill of a column the same migration adds. Comments are stripped first (existing `stripSqlComments`), and referential actions (`ON DELETE` / `ON UPDATE`) are not matched. Update the header comment, `CONTRIBUTING.md` and the unit tests.

## Tasks

| Task | Repo | Title | Deps | Complexity | Model |
|---|---|---|---|---|---|
| drop-additive-migration-guard-1.1 | app-vitals/shipwright | test: drop the additive-only platform migration guard | none | 2 | haiku |
| drop-additive-migration-guard-2.1 | app-vitals/agent | feat: classify data-changing migration SQL as breaking in the gate | none | 3 | sonnet |

## Dependency Map

```
[START]
  ├─ drop-additive-migration-guard-1.1 (no deps) — unblocks bump PR #6313
  └─ drop-additive-migration-guard-2.1 (no deps, optional)
```

Safe to deploy standalone: yes for both. 1.1 removes a test; 2.1 widens a classifier that only adds a pairing requirement for PRs that already change a migration.

## Decision Log

- Task 2.1 does not depend on 1.1: the two repos are independent and 2.1 is optional.
- No `@released` edge: nothing in 1.1 needs 2.1 to be published.
- Keep the sha256 pin: squawk does not check Shipwright's applied history against edits.
