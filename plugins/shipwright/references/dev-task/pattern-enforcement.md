# Pattern Enforcement (pre-flight and post-check)

Patterns are declared in `.shipwright/patterns/*.yml`, over the plugin default patterns (schema:
[patterns-schema.md](../patterns-schema.md)). dev-task reads them before building and re-checks them before
the PR opens. The post-check always runs: the defaults apply to a repo with no patterns of its own.

## Pre-flight (Step 5, before dispatch)

1. Read the repo's `.shipwright/patterns/*.yml` and the plugin defaults in
   `${CLAUDE_PLUGIN_ROOT}/scripts/../references/patterns/*.yml`, merged per the schema (a repo pattern that `extends` a default
   replaces it; a disabled default is off). List the files the task will touch (from the task description,
   acceptance criteria and plan).
2. Keep the patterns whose `paths` globs match those files (and whose `applies_when`, if set, matches a repo
   file). If none match, say in one line that no pattern applies and carry on. For each, record in the working
   notes: the pattern `id`, its `description`, and its `canonical_home` (the single place that rule's
   implementation lives). For `exemplar` patterns, name the file to copy.
3. Put those lines in the Step 5 brief under "Patterns to respect" so the subagent builds in the canonical
   home instead of adding a second implementation.

## Post-check (Step 8, before push)

Run synchronously from the worktree root. `--base` compares the ref as given, so pass the merge base of a
freshly fetched `origin/main`:

```bash
git fetch origin
bun "${CLAUDE_PLUGIN_ROOT}/scripts/pattern-check.ts" --repo "$PWD" --base "$(git merge-base origin/main HEAD)"
```

Stdout is one JSON document; exit 0 means no new or stale violations, no stale exemption and no invalid
config, 1 means at least one, 2 means a usage, load or baseline error. With `--base`, `new` holds only the violations this change introduced.

- **New violations** (`totals.new > 0`): fix what can be fixed within the task's own change, commit, and
  re-run. Never add to a baseline to silence a new violation; baselines only shrink. Anything left does not
  block: list each in the PR body with pattern id and file (and line). Do not paste the matched snippet into
  the PR body (a security pattern's match may be a secret, and the repo may be public).
- **Stale entries** (`totals.stale > 0`): the task fixed a baselined violation. Run the same command with
  `--update-baseline` and commit the shrunken baseline.
- **Stale exemptions** (`totals.staleExemptions > 0`): a `patternExemptions` entry in
  `.shipwright/suppressions.yml` matches nothing; remove that entry (listed in `staleExemptions`) and commit.
  Never add or widen an exemption to silence a new violation on your own authority: a person approves an
  exemption at review.
- **Invalid config** (`configErrors`): a `.shipwright/` file does not match its JSON Schema. Fix it when this
  change wrote it; otherwise list the file and field in the PR body.
- **Known violations** are pre-existing; leave them. Existing debt belongs to the entropy patrol.
- **Exit 2, or the script fails to run** (including a base that does not resolve): state the error in the PR
  body, using repo-relative paths, and continue; a broken pattern config is not this task's change.

Pattern results never set the task to blocked. Where the PR body carries the note:
[push-and-ci.md](push-and-ci.md).
