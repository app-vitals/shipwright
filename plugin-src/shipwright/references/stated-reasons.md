# Stated reasons for required steps not done

Shared by `{% cmd shipwright:dev-task %}`, `{% cmd shipwright:review %}` and `{% cmd shipwright:patch %}`.

When the run ends and a required step was not done, say why. End your final
message with one tagged line per required step you did not do, in this exact form:

```
[missed-step:<step-id>] <short reason>
```

- `<step-id>` is the step's number from the lists below, written exactly as listed (`6.5`, not `step-6` or `spec-compliance`). A dispatch type such as `shipwright:code-reviewer` also works. No spaces and no `]`. Readers also accept a `step-` prefix and a few aliases, but an id that matches no step is ignored.
- `<short reason>` is one line of plain text, at most 300 characters. Never put secrets, tokens or personal data in it.
- One line per step. Emit nothing when every required step was done.

## Step ids

- dev-task: `5`, `6`, `6.5`, `7`, `8`, `8.5`, `9`, `9b`, `10`
- review: `5`, `6.1`, `7`, `9.5`, `10.4`, `10.5`, `10.6`, `11a`, `11b`
- merge: `1a`, `1b`, `2a`, `2b`, `3a`, `3b`, `3c`, `4`, `5`
- patch: `3d`, `4a.6`, `4b`, `4c.5`, `5a.6`, `5a.6b`, `5a.7`, `5b`, `5c.5`, `6b.5`, `6b.6`, `6c`, `6d.5`, `6.5`

Example, for a dev-task run that skipped the spec compliance check:

```
[missed-step:6.5] spec check skipped: change was a one-line docs fix
```

## Steps that ran: `[step-ran:<id>] <result>`

Ten steps leave no other trace, so the run reports them itself. For each one you ran, end the
message with one line, in addition to any `[missed-step:...]` lines:

```
[step-ran:<step-id>] <short result>
```

- review: `5`, `6.1`, `9.5` (the gate outcome, `unaddressed=true|false`), `10.5`, `10.6`, `11a` (the pass script's output line)
- dev-task: `7` (`met=N partial=N not_met=N`)
- patch: `5a.6b`, `5a.7`, `6b.6`
- merge: `1a`, `1b`, `2a`, `2b`, `3a`, `3b`, `3c`, `4`, `5`

Same caps and scrubbing as reasons; one line per step; never for a step you did not run. A
step with no line reads unmeasured, never skipped.

The loop parses these lines and records them as self-reported reasons (on the gate
record, or for patch on the closing-message event).
A gate-retry run (prompt starting `[gate-retry]`) is asked for the same lines, one per
named step it still cannot run; they are recorded the same way.
They are informational only: **a missing reason never blocks the run**.
Do not delay, retry or fail a run to produce one, and do not invent a reason for
a step you did run.
