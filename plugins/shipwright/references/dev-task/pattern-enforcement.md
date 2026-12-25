# Pattern Enforcement (pre-flight and post-check)

Patterns are declared in `.shipwright/patterns/*.yml` (schema: [patterns-schema.md](../patterns-schema.md)).
dev-task reads them before building and re-checks them before the PR opens. A repo with no patterns
(`patternsDeclared: 0`) skips both; say so in one line and carry on.

## Pre-flight (Step 5, before dispatch)

1. Read the repo's `.shipwright/patterns/*.yml` (plugin defaults, when shipped, are merged under them per the
   schema). List the files the task will touch (from the
   task description, acceptance criteria and plan).
2. Keep the patterns whose `paths` globs match those files. For each, record in the working notes: the pattern
   `id`, its `description`, and its `canonical_home` (the single place that rule's implementation lives).
   For `exemplar` patterns, name the file to copy.
3. Put those lines in the Step 5 brief under "Patterns to respect" so the subagent builds in the canonical
   home instead of adding a second implementation.

## Post-check (Step 8, before push)

Run once, synchronously, from the worktree root:

```bash
bun "${CLAUDE_PLUGIN_ROOT}/scripts/pattern-check.ts" --repo "$PWD"
```

Stdout is one JSON document; exit 0 means no new or stale violations, 1 means at least one, 2 means a
load or baseline error.

- **New violations** (`totals.new > 0`): fix them in the code, commit, and re-run until `totals.new` is 0.
  Never add to a baseline to silence a new violation; baselines only shrink.
- **Stale entries** (`totals.stale > 0`): the task fixed a baselined violation. Run the same command with
  `--update-baseline` and commit the shrunken baseline.
- **Known violations** are pre-existing; leave them.
- **Exit 2**: record the error in the PR body and continue; a broken pattern config is not this task's change.

**The PR is blocked on new violations.** If `totals.new` is still above 0 after the fix attempts, do not push:
PATCH the task `status: blocked`, `blockedReason: pattern_violations`, name the pattern ids, and stop.
