# Extending Shipwright

> How a repo or team adds its own commands, skills, or scheduled automation on top of the shipwright plugin — without forking Shipwright itself.

## Overview

The `shipwright` plugin (artifact **A**, see [architecture.md](./architecture.md)) is repo-agnostic and ships one delivery loop: spec → plan → execute → review → deploy. A team that wants its own commands, skills, or repo-specific scheduled behavior on top of that loop has two supported paths, depending on how much they need:

- **A companion plugin** — a separate Claude Code marketplace plugin (their own repo, their own marketplace) installed alongside `shipwright` on the same agent, adding new commands/skills under their own namespace.
- **A custom cron** — a scheduled prompt on the agent that invokes a command from an installed plugin (shipwright's or a companion's), for autonomous behavior specific to their repo.

Neither path requires modifying `plugins/shipwright/` — that directory stays generic, shared, and upgradeable.

## Installing a companion plugin

`AgentPlugin` is a **list**, not a single-plugin slot: an agent can have any number of plugins installed side by side, including `shipwright` plus one or more companion plugins from your own repo or marketplace.

Install one via the admin CRUD API:

```
POST /agents/:id/plugins
```

Body: `{ name: string, version?: string, enabled?: boolean }`. See [agent-api-resources.md](./agent-api-resources.md#plugins) for the full request/response shape, plus `GET`/`PATCH`/`DELETE /agents/:id/plugins` for listing, updating, and removing plugins.

`name` follows the marketplace convention `plugin-name@marketplace-name` (e.g. `shipwright@shipwright`). Installing your own plugin (`mycompany-tools@mycompany-marketplace`) does not disturb the existing `shipwright@shipwright` install — both rows coexist on the agent, and the agent's Claude Code session loads commands and skills from every enabled plugin.

### Codex

The `shipwright` plugin also ships a Codex package (`plugins/shipwright/.codex-plugin/plugin.json`, marketplace at `.agents/plugins/marketplace.json`). Install it with `codex plugin marketplace add app-vitals/shipwright` then `codex plugin add shipwright@shipwright`. Codex has no `/shipwright:` namespace: invoke skills by name (`$shipwright:dev-task <task-id>`) or from `/skills`. To change the shipped plugin for both targets, edit `plugin-src/` and regenerate; see [plugins/shipwright/CLAUDE.md](../plugins/shipwright/CLAUDE.md) for fragments and the forbidden-string check.

## Namespacing convention

Claude Code commands are namespaced by plugin name — `shipwright`'s commands are invoked as `/shipwright:dev-task`, `/shipwright:review`, etc. Give your companion plugin its own name (e.g. `mycompany`) so its commands land under a distinct prefix:

```
/mycompany:deploy-notify
/mycompany:changelog-sync
```

This avoids any collision with `/shipwright:*` commands, keeps it obvious at a glance which plugin owns which command, and lets you install, update, or remove your plugin independently of shipwright's own release cadence.

## Custom cron jobs for scheduled automation

Crons are how Shipwright runs autonomous, scheduled behavior — the `shipwright-loop` and maintenance crons (entropy patrol, docs freshness, etc.) are all system crons under the hood. You can add your own **non-system** cron the same way, via the same API:

```
POST /agents/:id/crons
```

A cron created through this endpoint is always a normal (non-system) cron — system crons are reserved for Shipwright's own built-in maintenance jobs, created internally via reconciliation, and cannot be created through this public route (see [agent-api-ops.md](./platform/agent-api-ops.md#cron-jobs)). Non-system crons you create can be updated or deleted freely through the same CRUD routes; system crons reject modifications to `schedule`, `prompt`, and `preCheck`, but enabled-only PATCH requests are allowed to toggle the cron.

The cron's `prompt` field is a **plain string** — it is not scoped to any particular plugin. That means a custom cron's prompt can invoke any command from any plugin installed on the agent, including your own companion plugin's commands:

```json
{
  "schedule": "0 9 * * 1-5",
  "prompt": "/mycompany:changelog-sync",
  "channel": "C0123456789",
  "name": "changelog-sync-weekdays"
}
```

This is the mechanism for repo-specific scheduled/autonomous behavior — a nightly report, a weekly changelog sync, a custom compliance check — that doesn't belong in the shared `shipwright` plugin. See [agent-api-ops.md](./platform/agent-api-ops.md#cron-jobs) for the full field reference (schedule validation, delivery-target rules, `preCheck`, etc.).

### Custom system crons (per-repo scans)

Besides agent crons, each account can define its own **system crons**: scheduled jobs that file one task per covered repository, like the built-in patrol crons. Platform admins and account owners manage them on the system-crons settings page (`/admin/settings/system-crons`), in the account the page shows:

- **Create:** the "Add a custom cron" card takes an id, a name, a 5-field cron schedule, a title template and a description template (`{repo}` is the only placeholder), and the repository scope. The cron is created **disabled**, its schedule is read in **UTC** (there is no timezone field), and it belongs to that account only, so another account can reuse the same id.
- **Id rule:** lowercase letters, digits and hyphens, starting with a letter or digit, at most 63 characters, because the id is embedded in every task id the cron files. A built-in id, or an id already used in the account, is refused.
- **Edit:** the same fields except the id. Built-in crons keep a read-only name, schedule and templates and only take the repository choice.
- **Delete:** asks for confirmation, then removes the cron and its trigger history. Tasks it already filed stay. Built-in crons have no delete control (disable them instead).
- A rejected form (invalid schedule, duplicate or built-in id, empty template) shows its errors and saves nothing.

The page is a thin layer over `POST /system-crons`, `PATCH /system-crons/:id` and `DELETE /system-crons/:id` on the task store (each takes `?accountId=`), which you can call directly. See the [admin console glossary](https://shipwrightharness.com/docs/admin-console-glossary#system-crons).

## Benchmarking your own reviewer

A reviewer subagent from your own plugin can be run on the same labeled cases as the built-in one, from a clone, without changing anything in the shipped plugin. See [review-benchmark.md](./review-benchmark.md) to register, check and run it.

## Lightweight customization without a companion plugin

If all you need is to tweak config or data — not add a new command or skill — a full companion plugin is overkill. The `entropy-scan` skill, the `review` command, the `plan-session` command, and the `dev-task` command all support a local override file, `.shipwright/principles.yml` in the target repo, merged over the plugin's shipped default — the reference pattern for this kind of lightweight customization:

- Default: `<plugin-dir>/references/principles.yml`
- Override: `.shipwright/principles.yml` (project-local, merged by id over the default; disable a principle with `disabled: <reason>`). The legacy `.claude/shipwright/principles.md` is a deprecated fallback used in its entirety

**For `entropy-scan`:** Run `/entropy-scan --init` to seed the override file from the plugin default, then edit it to match your project's norms (disable entries, change severity, add project-specific checks).

**For `review`:** The code-reviewer subagent checks for a project-level override when evaluating test-readiness, architecture-layering, and security-domain adherence (Rules 6, 7, 8). If `.shipwright/principles.yml` exists it is merged by id over the default (legacy `.claude/shipwright/principles.md` is a deprecated fallback); otherwise, it loads the default. This lets teams define project-specific principles to inform code review severity and category mappings. The override, `.shipwright/security.yml` and `SECURITY.md` are read from the PR's base branch, so a PR cannot disable the principle or declare the exemption that would excuse it.

**For `plan-session`:** Step 5 (Task Breakdown) automatically checks for a project-level override before loading the default principles file. If `.shipwright/principles.yml` exists it is merged by id over the default (legacy `.claude/shipwright/principles.md` is a deprecated fallback); otherwise, it loads the default. This lets teams define project-specific principles to inform task scope and acceptance criteria.

**For `dev-task`:** Step 6 (Simplify) follows the same pattern as `plan-session`, checking for `.shipwright/principles.yml` (then the legacy `.claude/shipwright/principles.md`) before using the default. This allows projects to enforce project-specific architecture, testing, and security principles during code simplification.

See [`references/principles-pattern.md`](../plugins/shipwright/references/principles-pattern.md) for the full pattern — schema, override semantics, and init flow — shared by `entropy-scan` and `security-scan`.

Reach for this first if you just need different data or thresholds; reach for a companion plugin when you need genuinely new commands, skills, or scheduled behavior that doesn't fit inside shipwright's existing commands.

## See also

- **[agent-api-resources.md](./agent-api-resources.md)** — full request/response schemas for the Plugins endpoints.
- **[agent-api-ops.md](./platform/agent-api-ops.md)** — full request/response schemas for the Cron jobs endpoints.
- **[agent-api.md](./platform/agent-api.md)** — the core admin CRUD API: agents, authentication, env vars, and runtime config.
- **[review-benchmark.md](./review-benchmark.md)** — registering, checking and running a reviewer on the benchmark.
- **[architecture.md](./architecture.md)** — the four-artifact design and where the plugin fits.
- **[`references/principles-pattern.md`](../plugins/shipwright/references/principles-pattern.md)** — the principles override pattern in full.
- **[patterns.md](./patterns.md)** — enforced repo rules: defaults, overrides, baselines and the PR gate.
