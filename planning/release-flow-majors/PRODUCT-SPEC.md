# Release flow: breaking change = major, majors are adopted by tasks

## Problem
Platform bumps are owned by two parties at once: the bump workflow (`bump-agent.yml`) and consumer
"adopt" tasks that sit on the shared bump branch. The workflow defers whenever any task on the branch is
pending, in progress or pr_open, so a task still waiting on its dependencies holds the branch for days
(credential-hiding 13.2 held it while 14.5 needed a bump; the specialists lane stayed deferred for three
days). The deferral then produces `run-missing` and stale-deferral noise in the conductor. Breaking
changes are not reliably marked in the release version, so the pipeline cannot tell a breaking release
from a safe one.

## Goals
1. A change the breaking-change gate classifies as breaking ships as a semver major.
2. A major release waits only while an adoption task exists: it is bumped automatically only when no task is open on the bump branch. When one is, no bump PR is opened or merged and that consumer adoption task owns the whole bump (pin, docs snapshot, adaptation) through the normal dev-task/review/patch pipeline, on the shared bump branch.
3. Minor and patch releases auto-bump and merge when green, with no task involved.
4. The conductor shows a major as an explicit "waiting for adoption" state, not a failure.
5. Repos can list branches that do not bundle, so adoption tasks on the shared bump branch serialize with one PR each and never stack.

## Out of scope
Plugin-level platform specifics. The bundle config and gate semantics are generic; bump workflow, conductor and the `@released` edges stay in the shipwright and conductor repos.

## Success criteria
- A PR the gate classifies as breaking fails CI unless its title has `!` or its body a `BREAKING CHANGE:` footer.
- A major release produces no bump PR and a visible waiting state; a minor or patch release bumps and merges unchanged.
- A pending task whose dependencies are unmet never holds the bump branch.
- Two adoption tasks on `chore/platform-release` run one after the other, each with its own PR, and neither blocks the other's merge.
- The gate's unclassified paths no longer cause pairing demands for non-breaking template or docs changes.
