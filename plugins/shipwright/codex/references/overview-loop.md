Shipwright has two concerns: the Shipwright loop, and agent operations.

1. The Shipwright loop: how work gets built.
- New features start with prd, which ends in a spec or a roadmap.
- All new work goes through plan-session, which creates the tasks. Build tasks are not filed directly.
- The loop then runs dev-task, review, patch and merge (merge is opt-in). Running plan-session inside the loop is experimental.
- Each step is run by an agent or a person.
