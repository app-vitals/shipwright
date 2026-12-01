# Multi-account operation (multi-account)

## Problem

A deployment that started as one account needs to be split into several, without disrupting running work. Today most account features depend on the self-serve setting, settings with no account act as fallbacks for every account, admin-created work lands in the default account, and moving an agent does not move its task history.

## Design

- **Self-serve setting.** `SHIPWRIGHT_SELF_SERVE_ENABLED` controls only open signup and the tenant pod restrictions (label, network policy selection and CPU limit). All other account features behave the same with it on or off. With it off, invited users and existing account members can sign in; unknown users cannot create accounts.
- **Roles.** Only platform admins and the owner of an agent's account manage it. Members use it.
- **Agents.** Every new agent gets an account. One account: assigned without asking. Several: admins choose; owners create in their own account, in the deployment's default agent type. Per-account agent limits stay, with a neutral limit message.
- **Shared settings.** With several accounts, no new deployment-wide settings can be created, so one account's settings are never another's fallback. With one account or none, behavior is unchanged.
- **Admin-created work.** Agent tokens use the agent's account. Otherwise: the explicit account; else the single account that every involved repo resolves to (new admin lookup by repo); else the caller must choose. A failed lookup also asks. System cron tasks keep their definition's account.
- **Moving between accounts.** Two supported admin scripts, one per database (agents, members and settings; task data). Preview by default, safe to rerun, reversible, refusing unclear cases. Mapping files stay outside the repositories. No screen for this yet.
- **Rollout.** Ship code first. Move one account at a time: pause its scheduled jobs, let running work finish, move data, verify, resume. Members move in place so access and preferences survive.

## Public repository rule

Both repositories are public. Plans, task text for code tasks, branches, commits, PRs, code and test data use only generic names. Real mapping and rollout details live only on the human task in the task store.

## Breaking-change safety

- Role tests in shipwright are made tolerant of old and new behavior first (1.1), because the agent compat check does not run browser tests.
- Agent management is narrowed (2.1) before account features stop depending on the setting (2.2), so members never gain control in between.
- Pod restrictions stop applying with signup off (2.2) before any production agent is assigned an account.
- Published `@app-vitals/agent-*` exports stay additive-only; shipwright consumers wait behind a release gate (3.1).
- Account features appearing with signup off is a behavior change for single-account deployments; their flows stay unchanged apart from the new pages.

## Tasks

| Task | Repo | Title | Depends on | Human |
|------|------|-------|------------|-------|
| 1.1 | shipwright | test: accept old and new account behavior in role tests | none | |
| 2.1 | agent | fix: limit agent management to admins and owners | 1.1 | |
| 2.2 | agent | refactor: limit the self-serve setting to signup and pod restrictions | 2.1 | |
| 2.3 | agent | feat: assign new agents to accounts and set owner agent rules | 2.2 | |
| 2.4 | agent | feat: block new global settings with multiple accounts | 2.2 | |
| 2.5 | agent | feat: add account lookup by repo | none | |
| 2.6 | agent | feat: add a script to move agents, members and settings between accounts | 2.2 | |
| 3.1 | shipwright | chore: wait for the agent release | 2.1-2.6 | |
| 3.2 | shipwright | feat: choose accounts for admin-created work | 3.1 | |
| 3.3 | shipwright | feat: add a script to move task data between accounts | none | |
| 3.4 | shipwright | chore: clean up self-serve settings, docs and tests | 3.1 | |
| 4.1 | shipwright | chore: split a production deployment into accounts | 3.2, 3.3, 3.4 | yes |

```
[START]
  ├─ 1.1 tolerant role tests
  │    └─ 2.1 management limited ── 2.2 signup-only setting
  │                                   ├─ 2.3 new agents ──┐
  │                                   ├─ 2.4 settings ────┤
  │                                   └─ 2.6 move script ─┤
  ├─ 2.5 account lookup ─────────────────────────────────┴─ 3.1 release gate (also 2.1, 2.2)
  │                                                          ├─ 3.2 admin work ─┐
  │                                                          └─ 3.4 cleanup ────┤
  └─ 3.3 task-data move script ──────────────────────────────────────────────────┴─ 4.1 split (human)
```

## Decision Log

- Self-serve stays off on the deployment being split; it means open signup, plus pod restrictions until those are needed elsewhere.
- Members do not manage agents.
- Account limits stay as they are.
- Owners create only the deployment's default agent type.
- No per-account pod restriction setting yet. Enabling signup later on a split deployment needs a fresh look first, because restrictions would apply to every agent with an account.
- Admin-created work asks rather than defaulting when the account is unclear.
- Both move scripts are kept as supported admin tools.
- Not in scope: reviewing private names already present in public history.
