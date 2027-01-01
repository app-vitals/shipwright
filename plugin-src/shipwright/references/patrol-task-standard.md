# Patrol Task Standard

What a patrol-filed task carries. Every fix skill follows it for every finding it files. It is a
light version of what `{% cmd shipwright:plan-session %}` adds, not a plan session: work that needs
real planning goes to a person. Routes and their task shapes are in
[`{% cmd shipwright:task-store %}`](../skills/task-store/SKILL.md) "Finding routing"; a skill's own
fields (`Rule:` line, ids, `## Human steps`) stay as the skill defines them.

## What every task carries

| Carried in | Content |
|---|---|
| `acceptanceCriteria` | Specific, testable bullets, including a test decision: the test layers affected, the tests added, and the tests retired and why. If no test changes, say so and why. |
| `complexity` | Integer 1-5, scored with the [plan-session table](../skills/plan-session/SKILL.md#complexity-and-model-scoring). |
| `model` | `haiku`, `sonnet` or `opus`, from the same table. |
| `description` | The three lines below, above the skill's own `Rule:` line if it has one. |

```
Verdict: real debt | false alarm | rule weakness
Evidence: <what was read or run, with file:line, and what it showed>
Risk: <what can go wrong if this is changed, and if it is left>
```

- `real debt`: the finding is right and the code should change.
- `false alarm`: the rule is right, but this case is not a problem.
- `rule weakness`: the rule itself reports the wrong things or misses the point.

A **person-bound** task (`blocked` or `hitl: true`) also carries
`Recommendation: <what I would do> because <why>.` A blocked task has it in `blockedReason`, after
the question; any other has it in `description`.

Never quote a secret value in any of these.

The open-task cap script (`scripts/patrol-task-cap.ts`, relative to the plugin root) does not file a task
that lacks `acceptanceCriteria`, `complexity`, `model` or a person-bound task's `Recommendation:`.
It reports the task in `incomplete`, files the others, and a later run files the finding.

## Before filing

1. **Confirm the problem still exists** in the current code, following
   [pre-filing-verification.md](pre-filing-verification.md).
2. **List the callers before removing or tightening anything** (code, a permission, an input a
   function accepts, a check's threshold). Search for every use, including indirect ones, and put
   the list in `Evidence:`. Add an acceptance criterion that re-checks it and records the result in
   the PR.
3. **Add the repo pattern rules that apply** to the task's files to `acceptanceCriteria`. Load them
   and word them as plan-session does ([Repo Patterns](../skills/plan-session/SKILL.md#repo-patterns)
   and "Pattern rules in acceptance criteria").

## What goes to a person for planning

Route it `plan` when the fix involves any of these:

- more than one task
- a design choice
- a change to access or behavior
- a new blocking check

Adding a test needs no person.

A rule's route is a minimum: the agent may exceed it and never lowers it. From least to most human
involvement the routes are `auto`, `review`, `plan`; a pattern's `route: hitl` means `plan`. A task
the skill keeps human-only (`hitl: true`, such as credential rotation) stays so.

## False alarms and weak rules

Each `false alarm` and `rule weakness` is filed for a person, never `auto`, with the proposed
exemption or rule change: route `review` (`needs-review:`), or `plan` when the change itself needs
planning. The person decides.

The task text shows the exact entry or change proposed and explains the exemption, so it can be
decided without reading the schema:

- **Where it goes:** `.shipwright/suppressions.yml` in the scanned repo, under `suppressions` or,
  for a pattern finding, `patternExemptions`. Fields and match keys:
  [suppressions-schema.md](suppressions-schema.md).
- **`false_positive`:** the case is not a problem. It never expires. Some rules reject it
  (`contract`), so propose `accepted_risk` there.
- **`accepted_risk`:** the problem is accepted for now. It needs `expires`, by default 90 days after
  `date`; after that the finding comes back.

Where a finding has no suppression entry, say so and name what would stop it being filed again
([Would it be filed again?](../skills/system-cron-triage/SKILL.md#would-it-be-filed-again)).
Closing the task is not an exemption.
