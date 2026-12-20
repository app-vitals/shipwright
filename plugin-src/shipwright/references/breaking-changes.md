# Breaking Changes and Dependencies

The single definition of a breaking change, how to find who it breaks, and how to ship it safely.
Planning, review and dev-task link here instead of restating it. Pairing a contract with its
downstream consumers stays config-driven (`.shipwright/contract.json`, `DOWNSTREAM_CONSUMERS_*`)
and is not defined here.

## What is breaking

Optional additions are safe at any time: new tables, nullable columns, endpoints, optional fields,
methods. A new required field is not an optional addition. These are not safe:

- **Rename or removal** of a table, column, endpoint, field, method, type, export or flag.
- **Shape change** — a field's type, nullability, required-ness or allowed values change, or a
  required request field is added.
- **Behavior substitution** — the same name or shape now does something different (changed
  semantics, auth, defaults, ordering, error behavior, emitted events).
- **Constraint addition on populated data** — `NOT NULL`, foreign key or unique on a column that
  already has rows. It reads like an addition but fails on (or corrupts) existing rows unless the
  data was backfilled first.
- **Published contract consumed elsewhere** — an exported package API, a schema, a wire format or
  an event shape that code outside the changing repo or deploy unit depends on. Grep cannot see
  those consumers.
- **Build or release interface** — how artifacts are built, packaged, published or tagged, where
  they land, what signals are emitted, or what triggers downstream workflows. Dependents stop
  working silently rather than erroring.

Assume rolling deployments: clients and servers never deploy atomically.

## Enumerate consumers

Before proposing or accepting a breaking change, list every consumer with `file:line`:

1. Grep the repo for every reference to the old name, path or shape.
2. For published contracts and build or release interfaces, find consumers outside the repo from
   its docs, manifests, workflows and config. Say plainly which consumers could not be checked.
3. For a claim that something is sufficient or removable, enumerate the consumer's full call set
   (every path it requests) and check each call against the real handler or gate, not against
   docs, which can lag the code.
4. For a constraint addition, verify the backfill against live data: query the distinct values and
   confirm every group is covered. A mapping that matches the docs can still miss a real shape.

## Safe patterns

- **Atomic update** — one task or PR removes the old thing and updates every consumer.
- **Add, then migrate, then remove** — three sequential tasks: add the new beside the old, migrate
  all consumers, then remove the old. For a constraint: add nullable, backfill (and verify), then
  add the constraint only after the backfill has actually run.

A change that drops or renames something while a later task updates its consumers leaves a broken
intermediate state and is not safe to deploy on its own.

## Vocabulary

- **Task dependency** — an entry in a task's `dependencies` list: the task cannot start until the
  upstream task is done (merged by default). The suffixes `{ID}@released` and `{ID}@deployed` gate
  the edge on the upstream task being released or deployed instead.
- **Package dependency** — a library or tool a project imports, declared in a manifest and
  lockfile. Unrelated to the task `dependencies` edge; risk analysis for these lives in
  `dependency-risk-analysis.md`.

Do not use either term for the other.
