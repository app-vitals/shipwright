# Stated reasons for required steps not done

Shared by `/shipwright:dev-task`, `/shipwright:review` and `/shipwright:patch`.

When the run ends and a required step was not done, say why. End your final
message with one tagged line per required step you did not do, in this exact form:

```
[missed-step:<step-id>] <short reason>
```

- `<step-id>` is the step's id from the command's required-steps list (for example `6.5`, or a subagent name such as `shipwright:code-reviewer`). No spaces and no `]`.
- `<short reason>` is one line of plain text, at most 300 characters. Never put secrets, tokens or personal data in it.
- One line per step. Emit nothing when every required step was done.

The loop parses these lines and records them on the gate record as self-reported
reasons. They are informational only: **a missing reason never blocks the run**.
Do not delay, retry or fail a run to produce one, and do not invent a reason for
a step you did run.
