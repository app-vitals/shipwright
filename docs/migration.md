# Migration Guide

Durable notes for breaking changes and the steps needed to migrate across versions.

---

## Upgrade: `security-scan` reads `.betterleaks.toml`, not `.gitleaks.toml` _(system-cron-improvements-14.2)_

**Version**: next (system-cron-improvements-14.2)

**Who this affects**: repos scanned by `/shipwright:security-scan` that have a `.gitleaks.toml` with
an allowlist or rules of their own. Repos without that file need no change, and existing
`.gitleaksignore` entries still count.

The secret scan now runs Betterleaks v2, which cannot load a gitleaks allowlist. Until it is carried
over, values it allowed come back as `gitleaks-secret` findings, which `/shipwright:security-fix`
files as credential rotation tasks for a person. The scan prints a notice when a repo has
`.gitleaks.toml` but no `.betterleaks.toml`.

**Upgrade step**: add a `.betterleaks.toml` at the repo root before the next scan. An expression
that returns `true` drops the match:

```toml
prefilter = '''
matchesAny(attributes["path"], [`^tests/fixtures/`])
|| attributes["git.sha"] in ["{full commit sha}"]
'''
filter = '''
matchesAny(finding["secret"], [`^example_`])
'''

[extend]
useDefault = true
```

| `.gitleaks.toml` allowlist | `.betterleaks.toml` |
|---|---|
| `paths` | `matchesAny(attributes["path"], [...])` in `prefilter` |
| `commits` | `attributes["git.sha"] in [...]` in `prefilter` |
| `regexes` | `matchesAny(finding["secret"], [...])` in `filter`; use `finding["match"]` or `finding["line"]` if `regexTarget` says so |
| `stopwords` | `containsAny(finding["secret"], [...])` in `filter` |

Leave out the parts you do not use. Join alternatives with `||`. For an allowlist with
`condition = "AND"`, join its parts with `&&` in `filter`, which can read `attributes` too. Keep
`useDefault = true`, or the built-in rules are off. Your own rules and per-rule allowlists need the
changes in the [Betterleaks v2 migration guide](https://github.com/betterleaks/betterleaks/blob/v2.0.3/docs/v2_migration.md).
Check the file with `betterleaks config check --config .betterleaks.toml`.

Keep `.gitleaks.toml` if your CI or a hook still runs gitleaks.

---

## Breaking: read-only tokens cannot list `/tokens`, and `prUrl` must be http(s) _(security-posture-security-contract-missing)_

**Version**: next (security-posture-security-contract-missing)

**Who this affects**: scripts and self-hosted tools that call the task-store API and do either of these:

- **Call `GET /tokens` with a read-only admin token**, such as the one seeded by
  `TASK_STORE_SEED_READONLY_TOKEN`: this is now a `403`. Read-only tokens now get `403` on every
  `/tokens` route; the writes already returned it.
- **Write a task `prUrl` that is not an `http://` or `https://` URL** through `POST /tasks`,
  `POST /tasks/bulk` or `PATCH /tasks/:id`: this is now a `400`. `null` and `""` are still accepted.
  One bad `prUrl` rejects the whole request, so a `PATCH` changes nothing and a bulk insert creates
  no tasks.

**Upgrade step**: to check what a token is, call `GET /whoami`, which returns only that token's
`{ readOnly, agentId }`. To list tokens, use a writable admin token. Send a full PR URL in `prUrl`,
or leave it out. Stored values need no change: a stored `prUrl` that is not http(s) stays readable,
but admin pages do not link it.

If the MCP server and the task-store run different versions during the upgrade, the MCP server still
starts but may warn that its token could not be verified as read-only.

---

## Breaking: platform 20.0.0 removes the old credential paths

**Version**: `@app-vitals/agent-*` 20.0.0

**Who this affects**:

- Automation that sends a literal `credentialValue` to an agent's credential routes or to a
  template: a new literal is a 422. Stored literals are still served.
- Installs without `SHIPWRIGHT_ENCRYPTION_KEY`: there is no secret store, so a new route cannot
  be given a credential of its own.
- Routes still on an `agent-env:KEY` source: they are not served.
- Anything that writes a variable whose name an enabled credential route already sets: a new or
  changed value is a 422.
- Accounts with an all-types template: the admin converts it into per-type templates at boot and
  does not start if it cannot.

**Upgrade step**: create a secret and send `credentialSource: "secret:NAME"` instead of a
literal, repoint `agent-env:` routes, and check the list in
[upgrade-secrets-and-connections.md](./platform/upgrade-secrets-and-connections.md#breaking-change-old-credential-paths-are-removed)
before upgrading.

Platform 19.0.0 (included in this bump) removed `runtime/workspace/mise.toml.template`.
Shipwright does not read it, so no action is needed.

---

## Breaking: platform 18.0.0 refuses managed names as variables

**Version**: `@app-vitals/agent-*` 18.0.0

**Who this affects**: anything that writes `GH_TOKEN`, the Slack tokens or app details, the
voice keys, the model sign-in values (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `CODEX_API_KEY`), `SHIPWRIGHT_TASK_STORE_ADMIN_TOKEN` or the
platform-set tokens as an env var, through the env routes, `POST /agents` or a template item.
A new or changed value under these names is now a 422, and writing or deleting such a variable
no longer changes a stored token or Slack app detail. A template that holds `CODEX_API_KEY` no
longer gives it to new agents. `rotate-leaked-key` refuses these names and says where to set
them.

**Upgrade step**: stop sending these names as variables, and move any template
`CODEX_API_KEY` item into an account secret. See
[upgrade-secrets-and-connections.md](./platform/upgrade-secrets-and-connections.md#breaking-change-managed-names-are-no-longer-variables).

---

## Upgrade: environment waivers count in the readiness score, and `status: met` _(system-cron-improvements-2.1)_

**Version**: next (system-cron-improvements-2.1)

**Who this affects**: repos with `rule: environment` entries in `.shipwright/suppressions.yml`.

- **A repo with a valid waiver may see its score rise.** The score used to ignore the file; an active
  waiver is now `n/a`, which counts as a pass. An expired waiver still has no effect.
- **Plugin versions before this one reject a file that contains `status: met`.** They treat the whole
  file as invalid: the CVE gate, `pattern-check` and the environments scan fail, and the security and
  entropy scans apply no suppressions. Upgrade every agent and CI job that reads the file before
  adding a `met` entry ([suppressions](./suppressions.md#a-goal-met-another-way)).
- Existing files need no change.
- Each open item in `docs/patrols/environments.md` gains its goal, so the next scan of a repo with open
  items opens one docs PR.

---

## Breaking: six default patterns and three detector types are retired _(patrol-rule-improvements-5.1)_

**Version**: next (patrol-rule-improvements-5.1)

**Who this affects**: a repo that runs `pattern-check` and has a `.shipwright/patterns/*.yml` file
that extends or disables a retired default or uses a retired detector type, or has a baseline or
exemption for one. A repo with none of these only stops getting the findings.

These rules needed judgment that a text match cannot make, so most of their hits were false alarms.

| Retired default | Its detector type |
|---|---|
| `shipwright/authz-in-service` | `forbidden-pattern` (kept) |
| `shipwright/client-factory` | `forbidden-pattern` (kept) |
| `shipwright/least-privilege-tokens` | `forbidden-pattern` (kept) |
| `shipwright/default-deny-routes` | `route-auth` (retired) |
| `shipwright/constant-time-secrets` | `secret-comparison` (retired) |
| `shipwright/no-secrets-in-logs` | `secret-logging` (retired) |

`shipwright/layering`, `config-format`, `no-client-side-filtering` and `required-scope-argument`
are unchanged. The settings `public`, `mounted_behind_auth`, `guard_names`, `secret_names`,
`logger_names` and `safe_callees` went with the detectors and are no longer valid in
`detector.replace`.

**What fails**: `pattern-check` exits 2 with `<file>: extends: shipwright/<id> is retired; ...` (or
`detector.type: <type> is retired; ...`), and runs no pattern until it is fixed.

**Upgrade steps**:

1. Delete each pattern file the error names. To keep a rule that used `forbidden-pattern`, replace
   `extends` with the full definition instead (`kind`, `description`, `detector`, `paths`), copied
   from the default file in the plugin version you are leaving. The three retired detector types
   have no replacement: a route sweep test checks authentication better than `route-auth` did.
2. Delete the baselines of the patterns you removed: `.shipwright/patterns/baselines/<id>.json`, and
   `.shipwright/patterns/baselines/shipwright/<id>.json` for a default you ran unchanged. A leftover
   baseline is not reported, and `--update-baseline` does not remove it.
3. Delete their `patternExemptions` entries in `.shipwright/suppressions.yml`. A leftover entry matches
   nothing, so it is a stale exemption and fails the run (exit 1). `--update-baseline` does not touch it.
4. Run `pattern-check` again; it should exit 0.

**Open tasks**: the next `entropy-scan` no longer reports a retired rule, so `entropy-fix` cancels
that rule's tasks nobody has started and files no new ones. While `pattern-check` still exits 2, no
pattern task is closed. A task that is already claimed or has a PR stays open: finish or cancel it by hand.

**Reviews**: `/shipwright:review` reads the pattern files of the base branch, so the PR that removes them
still gets the line `Pattern lens could not load: ...` in its review. It does not change the verdict.

**The concerns are still checked**, by an agent that reads the code: see the next entry.

This replaces the `client-factory` advice, the name-list keys and the `replace: [public]` example in the
two entries below.

---

## Upgrade: security principles are asked by review and the security patrol only _(patrol-rule-improvements-5.2)_

**Version**: next (patrol-rule-improvements-5.2)

**Who this affects**: a repo that is reviewed by `/shipwright:review`, or scanned by `security-scan` or
`entropy-scan`.

The `domain: security` entries of `references/principles.yml` are now one list of questions. Review asks them
of a PR and `security-scan` asks them of the repo. Each problem is confirmed by reading the code; what cannot
be confirmed is dropped. The six retired pattern rules map to entries:

| Retired rule | Entry |
|---|---|
| `default-deny-routes` | `authn_authz_boundary` |
| `constant-time-secrets` | `constant_time_secret_comparison` (new) |
| `no-secrets-in-logs` | `secrets_in_logs` |
| `authz-in-service` | `authorization_single_home` (new) |
| `client-factory` | `credentialed_client_single_home` (new; only clients that send a credential) |
| `least-privilege-tokens` | `least_privilege_tokens` |

**What changes**:

- **Review**: a confirmed problem blocks the PR. `.shipwright/security.yml`, `SECURITY.md` and
  `.shipwright/principles.yml` are read from the base branch, so a declaration or a disabled principle takes
  effect after it is merged, not in the PR that adds it. To add a public route, merge its declaration first.
- **`entropy-scan`** no longer checks the default security entries (`hardcoded_secrets`,
  `webhook_signature_verification` and `workflow_job_timeout` were the ones it did). A security entry your repo
  adds is still scanned. Their open entropy tasks are not closed automatically.
- **`security-scan`** files them instead, with new rule ids such as `secret-weak-compare` and `secret-in-log`.

**Upgrade steps**, only if you turned one of those three off or accepted a finding of one:

1. Copy its `disabled:` entry from `.shipwright/principles.yml` to `.shipwright/security-principles.yml`. Keep
   the first one: review reads it.
2. For an accepted finding, add a suppression with `rule: contract`, `class: <entry id>`, `path: <file>`,
   `status: accepted_risk` and an `expires` date ([suppressions](./suppressions.md)). The `rule: entropy` entry no longer matches anything. Findings of
   `hardcoded_secrets` have no suppression rule; disable the entry or rotate the credential.

---

## Upgrade: default patterns skip test files and read `services/` differently _(patrol-rule-improvements-1.2)_

**Version**: next (patrol-rule-improvements-1.2)

**Who this affects**: a repo that runs the `shipwright/` default patterns, directly or through a
repo pattern that `extends` one.

- `authz-in-service`, `client-factory`, `layering`, `no-client-side-filtering` and
  `required-scope-argument` now skip test files and test folders, and the security defaults also
  skip `test-support/` and `__mocks__/`
  ([what the defaults read](../plugins/shipwright/references/patterns-schema.md#what-the-defaults-read)).
  Overrides that `extends` a default inherit this, even when they set their own `paths`. A baseline
  or `patternExemptions` entry for a skipped file is now stale and fails the run.
- `client-factory` and `required-scope-argument` no longer read a folder inside a top-level
  `services/` as a service layer. Entries for those files are stale too. If your top-level
  `services/` holds layer subfolders, restore them with an override that adds `services/**/*.ts`:
  to `paths` for `client-factory`, and to both `paths` and `applies_when` for
  `required-scope-argument`, which can otherwise stay not applicable with no error
  ([example](../plugins/shipwright/references/patterns-schema.md#what-the-defaults-read)).
- `no-client-side-filtering` no longer matches `.tasks.filter(...)` or `.tasks.slice(...)`. To keep
  it, override `detector.pattern` with a regex that includes `tasks`. A baseline or exemption entry
  for such a line is stale.
- **Upgrade step**: run `pattern-check --update-baseline` to drop stale baseline entries, and delete
  stale `patternExemptions` entries by hand.

---

## Breaking: a `detector` list in a pattern override adds to the default's _(patrol-rule-improvements-1.1)_

**Version**: next (patrol-rule-improvements-1.1)

**Who this affects**: a repo whose `.shipwright/patterns/*.yml` file `extends` a default and relied
on its list replacing the default's, in `detector.exclude`, `allow`, `public`,
`mounted_behind_auth`, `from`, `home` or `function`. A shorter or empty list used to drop default
entries; now they stay. Regex settings (`guard`, `names`, `loggers`, `safe`, `pattern`) and
top-level fields such as `paths` and `applies_when` replace as before.

- A default entry that you meant to drop now stays. That can hide violations (`allow`, `public`,
  `mounted_behind_auth`, `exclude`, `home`) or report new ones (`from`, `function`).
- **Upgrade step**: name each list that must still replace in `detector.replace`, for example
  `replace: [public]`. In overrides that only repeated default entries to keep them, you can now
  delete the repeats.
- **Mixed versions**: an older plugin ignores `replace` and replaces every list, so deleting repeats
  changes its results, and it ignores the new `guard_names`, `secret_names`, `logger_names` and
  `safe_callees` keys. See the
  [patterns schema](../plugins/shipwright/references/patterns-schema.md#merge-rules) before you
  rely on them where an older plugin still runs.

---

## Upgrade: turn on MCP server member sign-in only after every pod runs this version _(mcp-agent-chat-4.6)_

**Version**: next

**Who this affects**: installs that set `mcpServer.memberSignIn=true`
(`SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN=true`), and anyone who later rolls the MCP server back
below this version.

- **Why**: a member's access token carries `admin: false` and is signed with the normal OAuth
  signing key. Only this version's MCP server limits such a token to the chat tools. An older
  server accepts it and serves it every read tool until it expires (access tokens last up to
  1 hour). An older server refuses a member's authorization code. It also refuses a member's
  refresh token, unless the member's email is on `SHIPWRIGHT_ADMIN_ALLOWED_EMAILS`: then it keeps
  issuing new `admin: false` access tokens, and only rotating the signing key stops them.
- **Upgrade step**: finish rolling every MCP server pod to this version before you set
  `memberSignIn=true`. During a mixed-version rollout, a request carrying a member's token can reach
  an older pod.
- **Before rolling back below this version**: set `memberSignIn=false` and wait until every pod has
  restarted with it. These pods then reject member tokens at once and issue no new ones. Then
  either wait 1 hour so the last member access tokens expire (only if no member's email is on the
  admin allow-list), or rotate
  `SHIPWRIGHT_MCP_SERVER_SIGNING_KEY` (the Secret named by `mcpServer.auth.signingKeySecret`).
  Rotating the key ends every OAuth token and registered client at once, admins' included, so
  every user has to connect their client again. Setting `memberSignIn=false` on its own does not
  protect the older pods.

---

## Breaking: the metrics service no longer accepts `METRICS_DASHBOARD_TOKEN`

**Version**: next

**Who this affects**: installs that set `METRICS_DASHBOARD_TOKEN` on the metrics service and have
a caller sending it as a bearer token. That caller now gets `401`; there is no deprecation period.

- The metrics service logs a startup warning while the variable is still set, and otherwise ignores
  it.
- **Upgrade step**: before upgrading, give each caller its own entry in `METRICS_API_KEYS`
  (`name:token:*`, comma-separated), switch the caller to that token, then remove
  `METRICS_DASHBOARD_TOKEN`.

---

## Breaking: `pattern-check.ts` loads the default patterns without `--defaults` _(pattern-exemptions-followups-2.4)_

**Version**: next (pattern-exemptions-followups-2.4)

**Who this affects**: any caller that runs `plugins/shipwright/scripts/pattern-check.ts` without
`--defaults`, for example a CI step.

- The run now loads the plugin's `shipwright/` default patterns, so it can report new violations or
  need baselines that it did not before.
- **Upgrade step**: run once with `--init-baseline` and commit the baselines, or `extends` / disable
  the defaults that do not fit. Pass `--no-defaults` to keep the old behaviour.

---

## Breaking: duplication decisions move into `.shipwright/suppressions.yml` _(patrol-standards-enforcement-5.5)_

**Version**: next (patrol-standards-enforcement-5.5)

**Who this affects**: every repo the duplication patrol scans that has a
`docs/duplication-decisions.md` file (the location the 1.505.0 note above asked for).

- `/shipwright:duplication-scan` and `/shipwright:duplication-fix` no longer read
  `docs/duplication-decisions.md`. An entry left there is ignored, so its pattern is proposed again.
- **Upgrade step**: in every scanned repo, move each entry into `.shipwright/suppressions.yml` as a
  `rule: duplication` entry with match key `pattern` (the pattern's short name). Put the decision,
  rationale and revisit condition in `reason`; use `status: false_positive` for a permanent
  decision, or `status: accepted_risk` with an `expires` date for one with a revisit date. Then
  delete `docs/duplication-decisions.md`. Validate with
  `bun plugins/shipwright/scripts/suppressions.ts .shipwright/suppressions.yml`.
- **Upgrade the plugin before adding `rule: duplication` entries.** An older plugin rejects the
  unknown rule and treats the whole file as invalid, so security-scan applies none of its
  suppressions until the plugin is upgraded.

---

## Upgrade: deploy the task-store before the admin for `excludeKind` and ready/blocked `agentId` _(service-layer-consolidation-21.6)_

**Version**: next

**Who this affects**: installs that upgrade the admin and the task-store separately. The admin no
longer hides ideas or filters by agent after fetching; it relies on the task-store for both.

- **Upgrade the task-store first.** An older task-store returns `400` for `?excludeKind=` (unknown
  query parameter, see PLU-1.1 below), so the admin Tasks table and the public board fail to load
  until the task-store is upgraded.
- **The agent filter on Ready and Blocked needs the new task-store.** An older task-store ignores
  `?agentId=` on `?state=ready|blocked`, so the admin's agent filter silently stops narrowing those
  views until both services match.

---

## Breaking: platform 13.0.0 drops the env bundle fallback for runtime-only secrets

**Version**: `@app-vitals/agent-*` 13.0.0 (this repo pins 13.0.1)

**Who this affects**: any agent that still holds Slack tokens, voice keys, the task-store
admin token or the tools token only in its env bundle. The runtime and admin read these
from the runtime credential record only and ignore a bundle copy. No Shipwright call site
reads them from the bundle.

**Upgrade step**: before deploying, run the pre-rollout gate in
[encryption-at-rest.md](./platform/encryption-at-rest.md#required-before-upgrading-to-the-record-only-runtime-credentials)
until every `--verify` exits 0.

---

## Breaking: platform 10.0.0 no longer serves env-sourced credential routes

**Version**: `@app-vitals/agent-*` 10.0.0

**Who this affects**: any install with stored credential routes still on the legacy
env-sourced (env-bundle) source. On 10.0.0 the API rejects that source with a 422, and the
admin and runtime no longer serve stored routes that use it (the runtime drops each one and
logs its route name). See [credential-broker.md](./platform/credential-broker.md) and
[encryption-at-rest.md](./platform/encryption-at-rest.md#credential-routes-moving-from-env-sourced-routes-to-a-literal).

**Upgrade step**: before deploying 10.0.0, run the migration script from the admin image
(needs `DATABASE_URL_SHIPWRIGHT_ADMIN` and `SHIPWRIGHT_ENCRYPTION_KEY`). The script ships
inside the installed `@app-vitals/agent-admin` package, so run it from `/app`:

```bash
bun node_modules/@app-vitals/agent-admin/src/migrate-credential-route-sources.ts           # dry run, writes nothing
bun node_modules/@app-vitals/agent-admin/src/migrate-credential-route-sources.ts --apply   # only if the dry run reports routes
```

If the dry run reports no env-sourced routes, no action is needed. Otherwise `--apply` moves
each route to an encrypted literal (or `platform:NAME` for `SLACK_BOT_TOKEN`, `GROQ_API_KEY`,
`ELEVENLABS_API_KEY`) without rotating the value.

---

## Breaking: bundled PostgreSQL image repository moves to the GHCR mirror _(docker-hub-ghcr-mirror-3.1)_

**Version**: next (docker-hub-ghcr-mirror-3.1)

**Who this affects**: Helm installs that keep the bundled PostgreSQL subchart
(`postgresql.enabled: true`) and override any of `global.imageRegistry`,
`postgresql.image.registry` or `postgresql.image.repository` — including installs that pin
`postgresql.image.registry: docker.io`. Installs that override none of these need no action:
the default image is the same digest, now pulled from `ghcr.io/app-vitals/mirror`.

- `postgresql.image.repository` changed from `bitnami/postgresql` to
  `app-vitals/mirror/bitnami/postgresql`, and `postgresql.image.registry` from `docker.io` to
  `ghcr.io`.
- A registry override now renders
  `<your-mirror-registry>/app-vitals/mirror/bitnami/postgresql@sha256:…`. If your mirror does
  not hold that path, the PostgreSQL pod hits `ImagePullBackOff` after `helm upgrade`.
  Pinning `postgresql.image.registry: docker.io` likewise renders
  `docker.io/app-vitals/mirror/bitnami/postgresql@sha256:…`, which does not exist.
- A repository-only override (for example `repository: bitnami/postgresql` with a concrete
  tag) now picks up the `ghcr.io` default registry and renders
  `ghcr.io/bitnami/postgresql:<tag>`, which also fails to pull.

**Upgrade step**: before upgrading, set the registry and repository together to the
location that holds the image:

```yaml
postgresql:
  image:
    registry: docker.io              # or your mirror's registry
    repository: bitnami/postgresql   # or the path your mirror uses
```

---

## Upgrade: per-account system crons _(system-crons-per-account)_

**Version**: next

**Who this affects**: every deployment that runs system crons, and anything that calls the
`/system-crons` routes with an admin token.

- **No boot-time insert; every account lists the built-ins disabled.** The built-in crons are no
  longer inserted at boot. Each account lists all of them, disabled until someone enables one.
- **Enabled crons keep running where they were.** A cron already enabled keeps running in the account
  that held it. If that was `default` and your agents live in another account, the system-crons page
  shows a banner (platform admins, one non-default account) that moves them on confirmation.
- **Send `accountId` on every by-id call.** Every `/system-crons/:id` call from an admin token must
  send `accountId`; without it the call is a `422`.
- **Task ids outside the bootstrap account include the account id.** They become
  `SC-{cron}-{slot}-{accountId}-{owner}-{repo}`; the bootstrap account keeps the old shape.

---

## Breaking: system crons are per account; single-cron routes need an account _(SCPA-1.3)_

**Version**: next (SCPA-1.3)

**Who this affects**: anything that calls the task store's `/system-crons/:id/...` routes with an
admin token and no `?accountId=`, and anything that expected the task store to seed system-cron
rows at boot.

- `PATCH /system-crons/:id`, `POST .../enable`, `.../disable`, `.../fire`, `GET .../last-trigger`
  and `.../triggers` act on one `(accountId, id)`. An admin token must pass `?accountId=<id>`
  (`422` naming `accountId` otherwise; nothing is written). Agent tokens use their own account.
  The by-id lookup across every account is gone.
- The eight built-in crons are resolved from code for every account; boot no longer seeds or
  re-applies rows. Enabling, disabling or scoping a built-in creates the account's row. Existing
  rows keep their `enabled`, `enabledAt` and scope, so crons that were firing keep firing; their
  stored name, schedule and templates are ignored in favour of the code.
- `GET /system-crons?accountId=` now includes every built-in (disabled until enabled), and each
  cron carries `builtIn`; `createdAt`/`updatedAt` are `null` for a built-in the account never
  stored. `POST /system-crons` with a built-in id is `409`; a custom id may repeat across accounts.

No upgrade step is needed for the in-repo callers (the admin scheduler and system-crons page
already send the account).

---

## Breaking: no implicit `default` account for task-store writes _(account-consistency-7.1)_

**Version**: next (account-consistency-7.1)

**Who this affects**: anything that writes to the task store with an admin token without naming an
account, and agent tokens whose agent has no account.

- An admin-token write with no resolvable account is now a `422` (`reason: "account_required"`,
  the error names `accountId`) instead of landing in `default`: PR claim and census, system-cron
  create, patrol findings, cron runs, coverage and readiness snapshots, the single-session routes
  without a slug lookup, and task, plan and document creates with no account lookup. Pass
  `?accountId=<id>` (the four snapshot/run/finding routes also accept `accountId` in the body).
- An agent token with no account has no access: an unassigned agent (the scope resolver returns
  `accountId: null`) and, on a store with no scope resolver, every agent token unless
  `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID` names the store's account.
- **Standalone stores**: set `SHIPWRIGHT_TASK_STORE_ACCOUNT_ID` (the local image and
  `task store:local` already set it to `default`). The built-in system crons need no seeding: they
  resolve for that account from code; existing rows keep their account.

### Upgrade steps and what else changed (account-consistency-7.2, 7.3)

- **`default` is a normal account.** Local and self-host installs create it at bootstrap (the
  local image entrypoint inserts it idempotently); nothing falls back to it any more. Code that
  relied on the implicit fallback must name an account.
- **No code or database defaults.** The `DEFAULT_ACCOUNT_ID` parameter defaults and the admin copy
  of the constant are gone, and the `20261209000000_drop_account_id_defaults` task-store migration
  drops the `@default("default")` from `accountId` on the 11 account-scoped models (tasks, pull
  requests, verification checks, coverage and readiness snapshots, cron runs, patrol findings,
  sessions, plan documents, system cron definitions and triggers). It is default-only: existing
  rows keep their account, and an insert with no account now fails at the database.
- **Order for platform deployments.** (1) Run the platform backfill (6.1): agents, templates,
  Slack config tokens and GitHub Enterprise apps with no account are set to `default`. (2) The
  platform constraint migrations (6.2, 6.3) make `Agent.accountId` and the template, Slack and
  GitHub App `accountId` required, with a unique index per account, and fail closed if any null
  remains, so a failed migration means the backfill missed rows. Re-run the backfill, then the
  migration. (3) Deploy the task store with the hard cut (7.1); then the default drop (7.3) is a
  safe no-op for existing data. The deployment-wide fallback and its guard are removed.
- **A missed caller shows up as a `422`** (`reason: "account_required"`) and an agent with no
  account as no access. Fix by passing `?accountId=` or assigning the agent an account; there is
  no warn-first period.

---

## Breaking: the duplicate-code patrol is renamed to `duplication-patrol` _(RDY-6.1)_

**Version**: 1.505.0 (RDY-6.1)

**Who this affects**: every deployment that enabled the duplicate-code patrol system cron, and
anyone invoking its commands by name.

- The system cron id is now `duplication-patrol` (display name "Duplication patrol": finds the
  same logic written in more than one place and proposes merging it).
- The skills and commands are now `/shipwright:duplication-scan` and
  `/shipwright:duplication-fix`. The old names are removed, with no forwarding stubs: a task queued
  before the upgrade that names an old command must be re-queued.
- The per-repo patrol doc is now `docs/patrols/duplication.md`, and queued task ids and branches
  use the `duplication-` prefix.
- The decisions registry moves out of `.claude/` to `docs/duplication-decisions.md`. Both skills
  read and write only that path and never read the old `.claude/shipwright/consolidation-decisions.md`.
  In every repo the patrol scans, move that file's entries to `docs/duplication-decisions.md`.
- **No data is backfilled.** A one-time task-store migration
  (`20261202000000_retire_consolidation_patrol`) deletes the old cron definition and every row keyed
  on the old id: claimed trigger slots, recorded runs and tracked findings. Pattern tracking
  restarts from zero; the Rule of Three re-accumulates occurrences on the next runs.
- **Enable and scope the new cron.** `duplication-patrol` is **disabled** by default in every account,
  like every built-in system cron, even if the old one was enabled. Enable it and set its repo scope on
  the admin system-crons settings page.
- The legacy one-time import shape (`--legacy-shape consolidation-ledger`, reading
  `state/consolidation-ledger.json`) keeps its name.

---

## Behavior: the four patrol crons become admin system crons _(PCR-6.1)_

**Version**: next (PCR-6.1)

**Who this affects**: every coding agent. The entropy, error, security and duplicate-code
(then "consolidation") patrols no longer run as per-agent crons.

- `entropy-patrol-maintenance`, `error-patrol-maintenance`, `security-patrol-maintenance` and the
  duplicate-code patrol's `-patrol-maintenance` cron are removed from the coding specialty
  defaults, and `reconcileSystemCrons()` deletes the four seeded rows from existing coding agents on
  the next reconcile. The other crons (including `learn-dream`) are untouched.
- The `check-patrol-scope.ts` and `check-error-patrol.ts` prechecks, and the duplicate-code
  patrol's precheck, are deleted.
- The patrols are now admin system crons that queue one task per repo. They ship disabled: enable
  them on the admin system-crons settings page.
- Legacy agent-local ledgers (`state/*-patrol-*.json`, `state/consolidation-ledger.json`) are
  imported once per repo, on its first run, by `cron-run-recorder.ts`. Nothing else reads them.
  The RSF-3.1 note below about `check-patrol-scope.ts` no longer applies.

---

## Breaking: `?offset` removed from list endpoints _(TPG-3.1)_

**Version**: next (TPG-3.1)

**Who this affects**: any task-store API client that paginates with `?offset=`.

- `?offset` is removed from every list route (`GET /tasks`, `/prs`, `/sessions`, `/verification-checks`,
  `/coverage-snapshots`, and the `/tasks/:id/events` and `/prs/:id/events` lists). Page with `?cursor=`
  and follow `nextCursor` until it is `null`.
- Responses no longer carry an `offset` field; `nextCursor` replaces it as the paging signal.
- A leftover `?offset` is a `400` on `GET /tasks` and `GET /sessions` (unknown query parameter, see
  PLU-1.1 below) and is ignored on the other list routes.

---

## Breaking: `GET /tasks` and `GET /sessions` reject unknown query parameters _(PLU-1.1)_

**Version**: next (PLU-1.1)

**Who this affects**: any task-store API client that sends a query parameter the list endpoint does
not document. Shipwright's own plugin, agent, admin, metrics and MCP server were audited and send
none; `list-query-callers.content.test.ts` (repo root) keeps that true.

- An unrecognised query parameter on `GET /tasks` or `GET /sessions` now returns `400` instead of
  being ignored. Before, a misspelt filter (`?sesion=x`) silently widened to the whole store.
- The body names every offending parameter and lists the accepted ones, for example
  `{"error":"unknown query parameter: sesion (accepted: status, state, source, session, ...)"}`.
- The accepted set is the key set of the zod query schema that generates `task-store/openapi.json`
  (`TaskListQuerySchema`, `SessionListQuerySchema`), so the allow-list and the docs cannot drift.
  The check is the shared `rejectUnknownQuery()` helper in `task-store/src/lib/`, reused by new
  list routes.
- Stray parameter or typo? Compare the name in the error with the `accepted:` list. A close match
  (`sesion` for `session`, `repos` for `repo`, `agent` for `agentId` on sessions) is a typo: fix the
  spelling. A name with no close match is a stray: drop it, because the endpoint never read it.
  A parameter that belongs to another endpoint, such as `prNumber` or `reviewState` (`GET /prs`),
  or an admin UI page parameter such as `view`, is also a stray on these two endpoints.
- A documented parameter with a bad value still returns `400` from schema validation, as before.

---

## Breaking: task-store drops `deploying`, `deployingAt`, the `deploy` PR phase and `readyForDeployAt` _(MPD-3.5)_

**Version**: next (MPD-3.5)

**Who this affects**: any task-store API client that still writes or filters on the removed values.
Shipwright's own loop, commands and admin/metrics stopped using them in MPD-3.1–3.4.

- `TaskStatus` no longer has `deploying` and `Task.deployingAt` is gone. `status=deploying` on
  `GET /tasks`, `POST /tasks`, `POST /tasks/bulk` and `PATCH /tasks/:id` returns `400`. A
  `deployingAt` key in a task write body is silently stripped, like other removed fields.
- `PrPhase` no longer has `deploy` and `PullRequest.readyForDeployAt` is gone. `phase=deploy` on
  `POST /prs/claim` or `PATCH /prs/:id` returns `400`. `POST /prs/claim-next` now claims an
  approved PR in phase `merge`, and approval (`reviewState=approved`) stamps `readyForMergeAt`.
  FIFO aging is `COALESCE(readyForReviewAt, readyForPatchAt, readyForMergeAt)`.
- Migration `20261108000000_drop_deploying_status_deploy_phase` runs on task-store boot. It moves
  every `deploying` task to `merged`, clears `phase` and the claim fields on every `phase=deploy`
  PR, and copies `readyForDeployAt` into `readyForMergeAt` where that is unset, before it recreates
  both enums and drops the two columns. Nothing to do by hand.

---

## Breaking: the admin is built on `@app-vitals/agent-admin` 0.7.1 _(AGR-4.2)_

**Version**: next (AGR-4.2)

**Who this affects**: anyone importing platform admin modules from `@shipwright/admin/*`, running
admin Prisma commands with `--schema=prisma/schema`, or creating admin migrations in this repo.
Deployments upgrade by rolling out the new admin image as usual.

- The platform admin (API, UI, auth, Prisma schema, the single migration history) now comes from
  the registry package `@app-vitals/agent-admin`, pinned to the same exact version as
  `@app-vitals/agent-lib`. `admin/` keeps only `src/main.ts` (the composition root), `src/coding/`
  (the coding extension), the composed `openapi.json` and `prisma.config.ts`.
- `@shipwright/admin` now exports only `./main`, `./coding/*`, `./openapi.json`, `./prisma.config`
  and `./package.json`. Import the platform admin from its curated entrypoints
  (`@app-vitals/agent-admin/boot`, `/ui`, `/auth`, `/services`, `/openapi`, `/testing`); reach for a
  deeper `@app-vitals/agent-admin/<module>` path only for a module those entrypoints do not export.
  `admin/openapi.platform.json` is gone; the package ships its own copy.
- Admin Prisma commands run from `admin/` with no `--schema` flag: `admin/prisma.config.ts` points at
  the schema and migrations inside the installed package. `task db:provision` is unchanged;
  `task db:migrate` now exits with a pointer, because new admin migrations are created in the
  platform repository.
- On first boot the admin applies five new, additive migrations from the package:
  `20261025000000_add_agent_ask`, `20261026000000_add_agent_pod_service_account`,
  `20261027000000_add_cron_run_transcripts`, `20261028000000_add_cron_run_now` and
  `20261028000000_add_repo_access_to_github_installations_snapshot` (new tables and nullable
  columns only; existing migrations are unchanged).
- New platform features are off unless their flag is `enabled`, and the chart sets none of them by
  default: agent ask (`SHIPWRIGHT_AGENT_ASK_ENABLED`), chat-credential routes
  (`SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED`), the platform doc route (`SHIPWRIGHT_ADMIN_DOC_ENABLED`),
  cron-run transcripts (`SHIPWRIGHT_TRANSCRIPT_API_ENABLED`), cron run-now
  (`SHIPWRIGHT_CRON_RUN_NOW_ENABLED`), the per-agent pod ServiceAccount
  (`SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED`) and the runtime's per-repo GitHub access
  check (`SHIPWRIGHT_AGENT_REPO_ACCESS_CHECK_ENABLED`). Unflagged additions: the
  `POST /agents/{id}/repos` and `DELETE /agents/{id}/repos/{owner}/{name}` routes (admin, the
  agent's own key, or `platform.ops`), the `platform.read` / `platform.ops` API-key scopes, and the
  "Signed commits" checkbox on the agent page of agents with a GitHub App.

---

## Behavior: entropy/security patrol crons gain a fail-closed repo-scope preCheck _(RSF-3.1)_

**Version**: next (RSF-3.1)

**Who this affects**: only agents that had **manually enabled** `entropy-patrol-maintenance` or
`security-patrol-maintenance` (both ship `enabled: false`). Agents that left them off are
unaffected — the new gate only runs when the cron ticks.

`entropy-patrol-maintenance` and `security-patrol-maintenance` previously carried no `preCheck`
and dispatched a bare prompt with no repo argument, leaving the agent to improvise which
repo(s) under `repos/` to scan. Both now declare
`preCheck: shipwright:check-patrol-scope.ts` in
[`admin/src/coding/coding-specialty-defaults.ts`](../admin/src/coding/coding-specialty-defaults.ts), which resolves the
agent's configured repos and emits the in-scope repo list as the cron's actual prompt.

**What changed on upgrade**: `reconcileSystemCrons()` runs on every agent boot and keeps system
crons in sync with the specialty defaults, including `preCheck`. It does not diff fields or preserve
operator state beyond `enabled` and the row id, so the first boot after upgrading past this
version rewrites these two crons' `preCheck` from `null` to `check-patrol-scope.ts` with no
prompt and no log line. There is nothing to run by hand — but there is also no signal that it
happened.

**Impact**: `check-patrol-scope.ts` **fails closed**. If it resolves zero in-scope repos it
exits 1 with no output, and per the `preCheck` contract that skips the tick *silently* — no
Claude turn, no Slack message, no error. So an enabled patrol cron that was scanning every week
can go quiet after the upgrade if any of the following is true for the agent:

- the agent's `repos` list is empty (`GET /agents/:id/config` returns `repos: []`),
- none of the configured repos is actually cloned into the workspace's `repos/` directory, or
- the resolver can't reach the admin API — `SHIPWRIGHT_API_URL`, `SHIPWRIGHT_AGENT_ID`, or
  `SHIPWRIGHT_AGENT_API_KEY` unset, or the config fetch returns non-2xx.

For the common case — an agent with `repos` configured and those repos cloned — the cron keeps
running, now scoped to exactly those repos instead of whatever it found on disk.

**What to check after upgrading** (only if you had either cron enabled):

1. Confirm the agent has repos configured and cloned:
   ```bash
   curl -sf -H "Authorization: Bearer $SHIPWRIGHT_AGENT_API_KEY" \
     "$SHIPWRIGHT_API_URL/agents/$SHIPWRIGHT_AGENT_ID/config" | jq '.repos'
   ```
   Each entry must also exist as a clone under the workspace's `repos/` directory — the
   resolver intersects the two, so a configured-but-uncloned repo contributes nothing.
2. Run the precheck directly from the agent's workspace to see what it resolves:
   ```bash
   bun plugins/shipwright/scripts/check-patrol-scope.ts; echo "exit=$?"
   ```
   `exit=0` plus a `Repos in scope for this patrol:` list means the cron will fire. `exit=1`
   with no output means it will silently no-op — fix the repo config or clones above.
3. After the next scheduled tick, confirm the cron ran via the admin cron-logs UI or
   `GET /agents/:id/crons/:cronId/runs`. A skipped tick still creates a run record, but with
   `skipped: true` and `skipReason: "preCheck:no-output"` — look for that rather than a
   missing run.

---

## Feature: `POST /agents` JSON API restored — programmatic agent creation _(APA-2.1)_

**Version**: next (APA-2.1)

**What this affects**: callers that want to create agents programmatically through the admin
JSON API. The `POST /agents` JSON route is now available again, alongside the web UI form at
`/admin/agents/new`. Both paths use the same underlying `createAgent()` implementation — they
are two callers of a single creation function, not two separate implementations.

**What changed**:

- `POST /agents` is now available and fully documented in the OpenAPI spec
  ([`admin/openapi.json`](../admin/openapi.json)). The route is **admin-only** (requires an
  admin-level `Authorization: Bearer` token or session cookie; per-agent tokens cannot call it).
- The request body is JSON (unlike the form's `application/x-www-form-urlencoded`), with required
  fields `name` and `typeName`, plus optional `runtime` (`"in-cluster"` for managed agents; omit
  or any other value means self-hosted), `reposRaw`, `authorAllowlistRaw`,
  `patchAuthorAllowlistRaw`, `memberEmailsRaw` (all newline-separated lists), and
  `restrictSlackToMembersRaw`.
- The response is a `200` with the created agent object in the same shape as `GET /agents/:id`,
  not a `302` redirect.
- Creation is transactional: any failure (missing fields, invalid type, malformed repos/allowlists,
  provisioning failure) leaves zero rows behind rather than a partial success.

**Migration**:

- **For humans**: no change — the web form at `/admin/agents/new` still works exactly as before
  and remains the friendlier path with guided UI for Slack/GitHub provisioning and credentials.
- **For scripted/API callers**: you can now use `POST /agents` with a JSON body instead of
  `POST /admin/agents` with a form body. See the `agent-platform:agent-admin`
  skill for practical curl examples. Both paths work and use the same implementation — pick
  whichever suits your caller better.

---

## Breaking: `POST /agents` JSON API retired — agent creation is UI-only _(ABF-3.2)_

**Version**: next (ABF-3.2)

**Who this affects**: only callers that created agents programmatically through the admin
JSON API (`POST /agents`). Every other `/agents/*` route is unchanged — `GET`/`PATCH`/`DELETE
/agents[/:id]`, `POST /agents/:id/provision`, `POST /agents/reconcile`, and all the per-agent
sub-resources (envs, crons, tools, tokens, plugins) stay exactly as they were.

The `POST /agents` route has been removed from the admin CRUD API
(`@app-vitals/agent-admin/agents-api`), along with its OpenAPI schema entry
and the corresponding generated types. Agent creation now happens exclusively through the admin
console's HTML form at `/admin/agents/new`, which submits to `POST /admin/agents` in
(`@app-vitals/agent-admin/admin-ui`). That form had already become the real
creation path — it is the only one that walks Slack app connection, GitHub auth, AI
credentials, and runtime selection — leaving the JSON route as a second, partial implementation
of the same seeding/provisioning logic that had to be kept in sync by hand.

**What changed**:
- `POST /agents` returns **404**. The route definition (`createAgentRoute`) and its handler are
  gone from `@app-vitals/agent-admin/agents-api`, and its now-unreferenced `CreateAgentBodySchema` request
  body — along with the `AgentSchema` response shape it returned — is gone from
  `@app-vitals/agent-admin/openapi-schemas`.
- `admin/openapi.json` no longer lists a `post` operation under `/agents` (only `get`), and the
  regenerated `@app-vitals/agent-lib/admin-types` drops the matching
  `paths["/agents"]["post"]` member — a **type-level** break for TypeScript clients generated
  from that package. A drift-guard check in `admin/src/admin-spec.smoke.test.ts` keeps the spec and
  the generated types in sync going forward (AGR-4.2: the test now verifies against the platform package's bundled schema).
- `AdminDeps.specialtyRegistry` is now unused by `agents-api.ts` and is retained only as an
  optional field for backward-compatible construction; the admin UI carries its own
  `specialtyRegistry` dependency for manifest-driven seeding.
- `scripts/hitl.ts` (the `task hitl` bootstrap) now creates the local dev `hitl` agent via
  `POST /admin/agents` instead of `POST /agents`, minting an admin session through the dev
  auto-login route first.

**Migration**:
- **For humans**: no action — use `/admin/agents/new` (`/admin/provision` still 302-redirects
  there). It is the sole supported creation path, and covers both self-hosted and in-cluster
  runtimes.
- **For scripted/API callers**: repoint at `POST /admin/agents`. It is an **HTML form
  endpoint**, not a JSON one, and differs from the retired route in four ways:
  1. **Auth** is a session cookie (`createUIAuthMiddleware`), not a bearer token. Outside
     production you can mint one via `GET /admin/dev-login` (dev-auth only); in production,
     drive it from a signed-in admin browser session.
  2. **Body** is `application/x-www-form-urlencoded`, not JSON. Field names:
     `name`, `type` (specialty, required — no implicit `"coding"` default), `runtime`
     (`in-cluster` for a managed/provisioned agent; absent/anything else means self-hosted, the
     inverse of the old `selfHosted` boolean), `repos` / `authorAllowlist` /
     `patchAuthorAllowlist` / `memberEmails` (newline-separated lists), and
     `restrictSlackToMembers`. Note `authorAllowlist` here is the *form field* name for the
     `reviewAuthorAllowlist` column.
  3. **Response** is a `302` — `Location: /admin/agents/:id` on success, or
     `/admin/agents/new?error=<reason>` on failure — not a `201` with a JSON agent body. Parse
     the created id out of the redirect target (see `parseCreatedAgentId()` in
     `scripts/hitl.ts` for a reference implementation) rather than reading a response body.
  4. **`slackId` is not settable at create time.** It is resolved and persisted automatically
     after Slack OAuth; backfill it with `PATCH /agents/:id` if you need to set it directly.
- **Seeding parity**: the form seeds `AgentTool`/`AgentPlugin` rows from the selected Agent
  Type manifest and rolls the agent row back on failure, exactly as the JSON route did. It does
  *not* seed `AgentMember` rows or merge `manifest.repos` into `repos` — those come from the
  form's own `memberEmails`/`repos` fields. No shipped specialty declares non-empty
  `members`/`repos`, so this is a no-op difference today.
- **Deploy order**: no constraint — the change is confined to the admin service, and the only
  in-repo caller (`scripts/hitl.ts`) ships in the same change.

---

## Breaking: bundled PostgreSQL bump 17 → 18 requires manual data migration _(PGU-1.4)_

**Version**: chart `1.20.58` (PGU-1.1)

**Who this affects**: only existing installs using the bundled `postgresql.enabled: true` path
that already have real data on a PersistentVolumeClaim. Fresh installs are unaffected — Postgres
18 is the tested, intended path for a new release. Installs running `postgresql.enabled: false`
(bring-your-own-Postgres, per
[`docs/deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md)) are also unaffected, since
this chart never touches their database.

PGU-1.1 moved the bundled `postgresql` subchart dependency in `charts/shipwright/Chart.yaml` from
chart `16.7.27` (PostgreSQL app `17.6.0`) to chart `18.11.3` (PostgreSQL app `18.6.0`), as part of
the chart version bump to `1.20.58`. This is a PostgreSQL **major**-version change, and major
upgrades are not in-place: `helm upgrade` reuses the release's existing PVC, so the new pod starts
PostgreSQL 18 binaries directly against a 17.x data directory. PostgreSQL refuses to do this and
the pod crash-loops with an error like `database files are incompatible with server` — there is no
automatic conversion, and no automated migration job is being built for this (confirmed not
currently needed by any live deployment).

**What changed**:
- `charts/shipwright/Chart.yaml`'s `postgresql` dependency: chart `16.7.27` → `18.11.3`,
  PostgreSQL app `17.6.0` → `18.6.0`.
- Chart version: `1.20.58`.
- A live release upgraded straight to `1.20.58`+ with an existing PVC will crash-loop on the
  bundled Postgres pod instead of starting cleanly.

**Migration**:
- **For fresh installs**: no action — install `1.20.58`+ directly.
- **For existing installs with data on the bundled PVC**, before upgrading, pick one:
  1. **Migrate the data.** Scale the app down first so nothing writes during the dump, then
     `pg_dumpall` from the old (17.x) instance to a SQL file:
     ```bash
     kubectl exec -n <ns> <release>-postgresql-0 -- \
       pg_dumpall -U postgres > shipwright-pg17.sql
     ```
     Upgrade the release and let the new PVC initialize empty on 18.x, then restore:
     ```bash
     kubectl exec -i -n <ns> <release>-postgresql-0 -- \
       psql -U postgres < shipwright-pg17.sql
     ```
     A `pg_upgrade` run against a copy of the old data directory is an equivalent alternative,
     but requires both major versions' binaries present in the same container.
  2. **Stay on PostgreSQL 17 for now** — pin `postgresql.image` back to a 17.x
     `bitnamilegacy/postgresql` build, or hold the release at chart `1.20.57`.
  3. **Switch to bring-your-own-Postgres** — set `postgresql.enabled: false` and manage the
     major-version upgrade on an external database instead.

  See the [`charts/shipwright/README.md`](../charts/shipwright/README.md) section "Upgrading to
  chart 1.20.58+ — bundled PostgreSQL 17 → 18" for the full command reference and image-pinning
  details.
- **Take a backup either way** — the chart does not snapshot the PVC for you, and `helm rollback`
  restores manifests, not data.

---

## Breaking: admin's `DATABASE_URL_SHIPWRIGHT_ADMIN` is now parsed by `pg`, not Prisma _(PS7-1.1)_

**Version**: next (PS7-1.1)

**Who this affects**: only operators running the admin service against their **own** PostgreSQL
(`externalDatabase.*` in the Helm chart — see
[`docs/deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md)). If you use the bundled
chart database, nothing changes.

Prisma 7 removed the bundled Rust query engine. The admin service now connects through a
`PrismaPg` driver adapter over a `pg.Pool` (`createAdminPrismaClient` from `@app-vitals/agent-admin/services`), so
`DATABASE_URL_SHIPWRIGHT_ADMIN` is parsed at runtime by
[`pg-connection-string`](https://github.com/brianc/node-postgres/tree/master/packages/pg-connection-string)
instead of by Prisma's engine. Two connection-string behaviors change as a result.

**What changed**:

- **Prisma-only query params are ignored at runtime.** `schema`, `connection_limit`,
  `pool_timeout`, and `pgbouncer` are Prisma engine params; `pg` does not understand them and
  drops them silently. The important one is `?schema=`: the Prisma **CLI** still honors it
  (`prisma migrate deploy` reads the same URL via `admin/prisma.config.ts`), so a
  `?schema=shipwright` URL would migrate the `shipwright` schema while the running service
  queries whatever the connection's `search_path` resolves to — normally `public`. That is a
  silent split between where your tables are and where the service looks for them.
- **`sslmode=require` now verifies the server certificate.** Under Prisma 6, `require` meant
  "encrypt, verify nothing" unless you also set `sslaccept=strict`. Under `pg`, `prefer`,
  `require`, and `verify-ca` are all treated as aliases for `verify-full`: `rejectUnauthorized`
  stays at Node's default `true`, so the certificate chain **and** hostname are checked. A
  Postgres fronted by a self-signed or private-CA certificate that connected fine under Prisma 6
  can now fail to connect at runtime — and it fails *after* `prisma migrate deploy` has already
  succeeded, because the CLI path runs first at boot.
- **Legacy `sslmode` aliases are pinned to `verify-full` for `pg`.** `pg` 8 warns at startup
  that `prefer` / `require` / `verify-ca` will adopt libpq semantics (for `require`: encrypt,
  verify nothing) in its next major. So a `pg` upgrade can't silently weaken verification, admin,
  task-store, and chat rewrite those three values to `sslmode=verify-full` in the string they hand
  to `pg.Pool` (`@app-vitals/agent-lib/pg-sslmode`), which also silences the warning. The env var itself is
  not modified, so the Prisma CLI still sees your original URL. An explicit
  `uselibpqcompat=true` opts out and is left untouched. Keeping `sslmode=require` in the URL is
  therefore the recommended form: the Prisma CLI's engine recognizes only
  `disable` / `prefer` / `require` and reads any other value (including `verify-full` and
  `no-verify`) as `prefer`.

**Migration**:

- **For existing records**: none — no schema change and no data migration.
- **If your URL carries `?schema=<name>`**: drop the param and instead give the admin role a
  default `search_path`, so the CLI and the runtime client agree:
  ```sql
  ALTER ROLE shipwright_admin SET search_path TO shipwright, public;
  ```
  Then verify after deploying: `prisma migrate status` should report no pending migrations and
  the service's `/healthz` should pass. Leaving `?schema=` in place is the failure mode above.
- **If your URL carries `connection_limit` / `pool_timeout` / `pgbouncer`**: remove them. They
  are now dead weight. Admin's pool sizing is `pg.Pool`'s default; its connect timeout is set in
  code (`DB_CONNECT_TIMEOUT_MS`, 10s).
- **If you relied on `sslmode=require` against a self-signed / private-CA server**, pick one:
  - **Keep verification, supply the CA** (preferred): keep `sslmode=verify-full` and point
    `sslrootcert=/path/to/ca.crt` at your CA bundle (mount it into the admin container).
  - **Restore the old non-verifying behavior**: change `sslmode=require` to **`sslmode=no-verify`**,
    which sets `rejectUnauthorized: false`. This encrypts but authenticates nothing — only
    appropriate on a trusted network path.
  - **Restore libpq semantics wholesale**: append `uselibpqcompat=true` alongside
    `sslmode=require`, which makes `require` mean "encrypt, don't verify" as libpq defines it.
- **Deploy order**: update the secret holding `DATABASE_URL_SHIPWRIGHT_ADMIN` **before** rolling
  out the new admin image. A stale URL surfaces as an admin pod that runs migrations
  successfully and then fails its first query (`?schema=`) or fails to connect at all
  (`sslmode=require` against an unverifiable certificate).

---

## Breaking: `POST /tasks/bulk` is atomic — no more partial success _(TSW-1.3)_

**Version**: next (TSW-1.3)

`POST /tasks/bulk` used to insert tasks one at a time, each in its own transaction, and
*skip* any task whose `id` already existed — the rest of the batch still landed and the
colliding IDs came back in `skipped`. It is now all-or-nothing: the whole array is inserted
in a single transaction, and any failure rolls the entire batch back.

**What changed**:
- A duplicate `id` anywhere in the batch now fails the whole call with **`409`** and inserts
  **nothing** (previously: that one task was skipped, the others were inserted, `200`).
- A webhook delivery failure now fails the whole call with **`502`** and rolls back every row
  inserted in that call.
- Exactly one `task.write` event fires per successful call, carrying every created row
  (previously: one event per task, or none, depending on the path).
- `skipped` is retained in the `200` response body for response-shape backward compatibility
  but is now **always `[]`** — collisions hard-fail instead of populating it.
- New batch-size cap: **at most 500 tasks per call** (`MAX_BULK_TASKS`), over which the call is
  rejected with `400`. The single transaction's budget scales with batch size
  (`WEBHOOK_TX_TIMEOUT_MS` floor + `BULK_TX_PER_TASK_TIMEOUT_MS` per task); the cap bounds it,
  so an oversized batch gets a clean `400` rather than a transaction timeout surfacing as a
  generic `500`.

**Migration**:
- **For existing records**: No action required — this changes request handling only, no schema
  change and no data migration.
- **For API consumers**: Stop reading `skipped` to detect collisions; branch on the status code
  instead. On a non-2xx, treat the batch as *entirely* un-inserted, resolve or drop the
  colliding `id`, and retry the whole batch — a rerun is idempotent once the collision is gone.
  Callers that relied on "post the batch, let dupes be skipped" as a cheap upsert must now
  de-duplicate before posting. Callers posting more than 500 tasks must chunk.
  The in-repo callers (`plan-session`, `entropy-fix`, `error-fix`, `security-fix`,
  `duplication-fix`, `test-fix`, `research-docs`) already treat a non-2xx `/tasks/bulk`
  response as "log the body and stop; the rerun is idempotent", so they needed no changes.
- **Deploy order**: no ordering constraint — the change is confined to the task-store service.

---

## Breaking: `Agent.authorAllowlist` field removed _(DBR-2.4)_

**Version**: next (DBR-2.4)

The `Agent.authorAllowlist` column has been removed from the admin schema, the API, and the
generated OpenAPI/admin-types artifacts. It is the *remove* step of an add-migrate-remove
rename sequence: DBR-2.1 added `reviewAuthorAllowlist` alongside the old column and
dual-wrote/dual-read both; DBR-2.2 migrated the admin UI to write only
`reviewAuthorAllowlist`; DBR-2.3 migrated the agent's runtime config-sync read path onto
`reviewAuthorAllowlist`, falling back to `authorAllowlist` only when absent. `reviewAuthorAllowlist`
is now the sole field — same shape, same validation (GitHub login strings).

**What changed**:
- The column is dropped from `admin/prisma/schema/` by migration
  `20260903150000_drop_agent_author_allowlist`.
- `POST /agents` and `PATCH /agents/:id` no longer accept an `authorAllowlist` body field —
  use `reviewAuthorAllowlist`.
- `authorAllowlist` is gone from the `GetAgentResult` / `AgentConfigResponse` response
  schemas returned by `GET|PATCH /agents/:id` and `GET /agents/:id/config`.
- `agent/src/index.ts`'s config-sync no longer falls back to `bundle.authorAllowlist`; it
  reads `bundle.reviewAuthorAllowlist` only. `resolveReviewAuthorAllowlist()` in
  `agent/src/coding/review-author-allowlist-ref.ts` dropped its `authorAllowlist` fallback
  parameter accordingly.
- `scripts/hitl.ts` now PATCHes `reviewAuthorAllowlist` (previously `authorAllowlist`) to
  keep the local dev `hitl` agent record's review-trigger allowlist in sync.

**Migration**:
- **For existing records**: No action required. Every row's `reviewAuthorAllowlist` was
  already backfilled from `authorAllowlist` by DBR-2.1's migration, so the dropped column
  carried no data that isn't already preserved.
- **For API consumers**: Send `reviewAuthorAllowlist` instead of `authorAllowlist` on
  `POST /agents` / `PATCH /agents/:id`, and read `reviewAuthorAllowlist` from responses. A
  stale client sending `authorAllowlist` gets its request silently ignored for that field
  (unknown body keys are dropped, not rejected) rather than a hard failure.
- **Deploy order**: this is the *remove* step of an add-migrate-remove sequence. Deploy it
  only after DBR-2.2 → DBR-2.3 (the consumer migrations to `reviewAuthorAllowlist`) are
  live — both are confirmed deployed on `main` as of this change.

---

## Breaking: `PullRequest.taskId` field removed _(PTL-3.1)_

**Version**: next (PTL-3.1)

The `PullRequest.taskId` column has been removed from the task-store schema, the API, and
the generated OpenAPI/MCP artifacts. It was never a reliable link: only ~10% of PR records
carried a value (0% in several repos), and being a single string it could not represent a
PR covering several tasks (the bundle case, ~7% of PR-linked task groups).

**What changed**:
- The column is dropped from `task-store/prisma/schema.prisma` (along with its
  `@@index([taskId])`) by migration `20260903110340_drop_pull_request_task_id`.
- `POST /prs/claim` no longer accepts a `taskId` body field.
- `GET /prs` no longer accepts a `?taskId=` filter.
- `PATCH /prs/:id` no longer lists `taskId` as a writable field.
- `taskId` is gone from the `PullRequest` response schema and from the `PullRequestEvent`
  audit-field allowlist.
- `GET /prs?blocked=true` still returns PRs whose linked task is blocked, but the link is
  now resolved live by `(Task.repo, Task.pr)` — so bundles work: any one blocked task
  blocks the PR.
- `agent/src/coding/pr-state-reconciler.ts` no longer opportunistically backfills the field after
  confirming a merge.

**Migration**:
- **For existing records**: No action required. The historical values are dropped with the
  column; nothing read them.
- **For API consumers**: Resolve a PR's task(s) with `GET /tasks?repo={org}/{repo}&pr={n}`
  instead. Sending `?taskId=` to `GET /prs` is a harmless no-op (an unrecognized query
  param is ignored, not rejected), and sending `taskId` in a claim body or `PATCH /prs/:id`
  is silently ignored — same rolling-deploy-safe behavior as the `requiresHumanApproval`
  removal below.
- **Deploy order**: this is the *remove* step of an add-migrate-remove sequence. Deploy it
  only after PTL-1.1 → PTL-2.2 (the consumer migrations to the live lookup) are live.

---

## New: `AgentProvisioner.canProvision`

**Version**: next

The `AgentProvisioner` interface gained a required `readonly canProvision: boolean`.
It reports whether the implementation actually creates cluster resources:
`KubernetesAgentProvisioner` sets it to `true`, `NoopAgentProvisioner` to `false`.

This exists because `NoopAgentProvisioner.provision()` returns plausible resource
names without touching a cluster. The admin console's **New Agent** form now offers
an "in-cluster" runtime, and without this flag an operator could pick it on a
deployment where provisioning is off, get a successful-looking create, and end up
with an agent row that has no pod behind it.

**For custom `AgentProvisioner` implementations**: add the property. Set it to
`true` if your `provision()` really creates the workload, `false` if it is a stub.
Nothing else in the interface changed.

---

## New: `TaskService.list()` multi-repo/org filters and distinct `orgs` field

**Version**: next (ORF-1.2)

`TaskService.list()` now accepts `repo` as `string | string[]` and a new `org: string | string[]`
filter (repo prefix match, e.g. `"app-vitals"` matches any `repo` starting with `"app-vitals/"`).
`TaskService.distinct()` now also returns a third field, `orgs: string[]` — the distinct
organization prefixes extracted from the `repos` it already returns.

- **`GET /tasks` HTTP route** — now accepts repeatable `?repo=` and `?org=` query params. `?repo=` can be passed multiple times (e.g. `?repo=org/a&repo=org/b`) to match any repo in the list; a single `?repo=` behaves identically to before (exact match). `?org=` matches any repo whose `org/repo` string starts with the given org prefix (e.g. `?org=app-vitals`), and is also repeatable. Both filters combine via AND intersection when supplied together.
- **`GET /tasks/distinct`** — now returns a third field `orgs: string[]`, containing the distinct organization prefixes extracted from all visible `repo` values (the `org` part of each `org/repo`). This field is live over HTTP, since the route passes `TaskService.distinct()`'s result straight through.

**For API callers**: `GET /tasks/distinct` responses gain a new `orgs` field — safe to ignore if your UI doesn't need it. `GET /tasks` now accepts repeatable `?repo=` and `?org=` query params, expanding filtering beyond single-repository queries.

**For TaskService implementations**: The `distinct()` method's return type has changed from `{ sessions: string[]; repos: string[] }` to `{ sessions: string[]; repos: string[]; orgs: string[] }`. If you override `distinct()`, update your implementation to compute and return the `orgs` array (extract unique organization prefixes from the `repos` array). The `list()` filters type gained `repo?: string | string[]` (single string keeps the old exact-match shape) and `org?: string | string[]`.

---

## Breaking: `dev-task`/`review`/`patch`/`deploy` require `shipwright-loop` (or an explicit target)

**Version**: next (WLS-6.1)

`dev-task`, `review`, `patch`, and `merge` no longer self-discover work. Each is now an
explicit-target-only executor: `dev-task` requires a task id, and `review`/`patch`/`merge`
require an `org/repo#number` PR. Candidate selection — deciding *what* to work on — now
happens exclusively upstream, in the `shipwright-loop` cron's in-process candidate
providers (`agent/src/coding/check-dev-task.ts`, `check-review.ts`, `check-patch.ts`,
`check-merge.ts`), which merge candidates and dispatch the winning item's command with its
id/PR embedded directly in the prompt. No self-search fallback remains inside any of the
four commands.

**Impact**: any agent running `shipwright-dev-task`, `shipwright-review`, or
`shipwright-patch` as **standalone crons** (i.e. without `shipwright-loop` enabled) will see
those crons go silently inert. Their stored prompt (e.g. `/shipwright:dev-task`) carries no
target, so the command responds `[silent]` and exits immediately on every tick — no error,
no Slack message, no work done.

**What to update**: enable the `shipwright-loop` system cron (`PATCH
/agents/:id/crons/:cronId` with `{"enabled": true}`, or via the admin UI). `dev-task`,
`review`, and `patch` are enabled by default, so once the loop is on, they resume working
automatically. `shipwright-merge` remains an explicit opt-in — its per-phase cron ships
`enabled: false`, so toggle it on separately if you also want merges driven by the loop.

---

## Upgrading to chart 1.6.132

Remove `metrics.provider.posthog.*` from your `values.yaml` before running `helm upgrade`. The `posthog` key is no longer accepted by the values schema — with `additionalProperties: false` still in place, Helm will reject the upgrade with a schema validation error if any `metrics.provider.posthog.*` keys remain.

```yaml
# Before (remove these lines)
metrics:
  provider:
    posthog:
      apiKey: "..."
      host: "..."
```

No replacement value is needed — the metrics service now auto-detects the provider.

---

## New: `GET /tasks/distinct` endpoint for filter autocomplete

**Version**: next (feat/afa-task-filter-autocomplete)

A new endpoint returns distinct non-null `session` and `repo` values across tasks, limited to the top 100 of each. This powers filter autocomplete in the UI:

```json
{
  "sessions": ["session-name-1", "session-name-2"],
  "repos": ["org/repo-1", "org/repo-2"]
}
```

Agent tokens are scoped to their own assigned tasks; admin tokens see all. Returns `200` with empty arrays if no tasks exist.

**What to update:**
- UI/client code implementing filter autocomplete can now call `GET /tasks/distinct` instead of fetching all tasks and computing distinct values client-side.
- The endpoint is backward compatible — existing code continues to work without changes.

---

## Breaking: `PullRequest.hitl`/`hitlNotifiedAt` and `Task.hitlNotifiedAt` columns dropped

**Version**: next (HSR-1.1)

The single overloaded `hitl` signal on `PullRequest` is split into two distinct signals, and
the dead `hitlNotifiedAt` fields are removed:

- **Removed**: `PullRequest.hitl`, `PullRequest.hitlNotifiedAt`, `Task.hitlNotifiedAt`.
- **Added**: `PullRequest.blocked` (Boolean, default `false`) — replaces `PullRequest.hitl` as
  the PR-level pipeline-block signal; `PullRequest.blockedReason` is unchanged.

A data migration accompanying this change clears `Task.hitl` on records that were actually
pipeline-escalation/spin-detection rather than genuine Type A infra tasks (moving still-open
ones to `Task.status = 'blocked'`), and carries forward open PRs' `hitl: true` into
`PullRequest.blocked: true` before dropping the old columns.

**Silent-drop behavior on `PATCH /prs/:id`**: `hitl` and `hitlNotifiedAt` are removed from
`PATCH_ALLOWED_FIELDS` and replaced with `blocked`. Because this repo assumes rolling
deployments, a stale client still running pre-migration code that PATCHes `hitl` or
`hitlNotifiedAt` in its request body will have those fields **silently stripped, not
rejected** — no error surfaces, the write is just a no-op on those fields specifically (any
other fields in the same PATCH still apply normally).

**What to update:**
- Any code/client PATCHing `PullRequest.hitl`/`hitlNotifiedAt` directly should migrate to
  `PullRequest.blocked`.
- Any code reading `Task.hitlNotifiedAt` should be removed — it was dead and has no
  replacement.

---

## `GET /tasks` and `GET /tasks/:id` response shape change

**Version**: next (feat/task-filters, feat/ts-api-blocked-by)

`GET /tasks` previously returned a bare `Task[]`. It now returns an envelope:

```json
{ "tasks": Task[], "total": number, "limit": number, "offset": number }
```

Each `Task` in the response now includes a `blockedBy` array describing why the task is not yet ready:

```json
{
  "tasks": [
    {
      "id": "task-1",
      "status": "pending",
      ...
      "blockedBy": [
        { "type": "hitl" },
        { "type": "dependency", "id": "dep-1", "status": "in_progress" }
      ]
    }
  ],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

`BlockedByEntry` is one of:
- `{ type: "hitl" }` — the task has `hitl: true`; it is never considered ready, regardless of `hitlNotifiedAt`
- `{ type: "blocked"; reason: string | null }` — the task is at `status: "blocked"`; `reason` carries `task.blockedReason` (or `null` when none was recorded)
- `{ type: "dependency"; id: string; status: string }` — a dependency task is not satisfied (see dependency satisfaction rules in `docs/task-store-lifecycle.md`)

These gates are independent and accumulate — e.g. a `status: "blocked"` task can also carry an `hitl` entry and/or unsatisfied-dependency entries in the same array.

When `blockedBy` is empty, the task is ready to execute (assuming it has `status: pending`).

**What to update:**
- Any code that calls `GET /tasks` and expects an array must unwrap `.tasks` from the response.
- `check-helpers.ts` in the plugin is updated in this PR. Agent in-process code can import shared helpers directly from `agent/src/coding/check-helpers.ts` (a ported native copy); custom plugin scripts still depend on the plugin version.
- Code that checks task readiness should use the `blockedBy` array instead of duplicating dependency logic.
- `GET /tasks?ready=true` is unchanged — it still returns `Task[]` (filtered to ready tasks only, with `blockedBy` also present).

---

## Repo-scoped task visibility for agent tokens

**Version**: next (feat/rbv-2-1-repo-scoped-visibility)

Agent tokens (as opposed to admin tokens) can now have a scoped list of repositories associated with them. When a scope is present, the task-store API enforces repo-scoped visibility:

- **Pool tasks (unassigned)** are now visible to agents whose repos include the task's `repo` field. Previously, unassigned pool tasks were only visible to admin tokens.
- **Task ownership** for individual task operations (`GET /tasks/:id`, `PATCH /tasks/:id`, `DELETE /tasks/:id`) now includes pool tasks in scope — an agent can access an unassigned pool task if the task's repo is in the agent's scope.
- **`GET /tasks?ready=true`** now passes the agent's scoped repos to `listReady()`, allowing agents to see ready pool tasks in their scope.
- **`GET /tasks?repo=X`** list queries now use an `agentScope` filter that includes both assigned tasks and repo-scoped pool tasks (OR union), instead of a simple `assignee` match.

**Configuration**: When the task-store is deployed with `SHIPWRIGHT_TASK_STORE_AGENTS_URL` and `SHIPWRIGHT_TASK_STORE_AGENTS_API_KEY`, the scope resolver fetches each agent's `repos` from the agents service and applies these rules. Without both env vars set, the scope resolver is disabled and agent tokens behave as before (no pool task visibility).

**For API callers**: If you are calling task-store endpoints directly with agent tokens:
- **Pool task visibility changes**: You may now see unassigned tasks with `repo` values that match your agent's scope.
- **No action required**: The changes are additive; existing assigned-task queries behave identically. Only the visibility of pool tasks expands.

**For implementers of `TaskService.listReady()`**: The method signature has changed from `listReady(agentId?: string)` to `listReady(agentId?: string, repos?: string[], filters?: TaskListPostFilters)`. Implementations that override `listReady()` must update to accept the `repos` parameter and apply the same filtering rule: include unassigned pool tasks whose `repo` is in the `repos` list. When `filters` is supplied, apply its `session`, `source`, `repo`, `org`, `claimedBy`, `pr`, `branch`, and `assignee` fields as post-filters after dependency resolution (never folded into the initial query, since a filtered-out task can still satisfy a dependency edge for an in-scope task).

---

## `AgentProvisioner.reconcile()` interface change _(v4.29.0)_

- **`reconcile(agentIds: string[])` → `reconcile(agents: Array<{ id: string; slug?: string }>)`**: The `AgentProvisioner` interface's `reconcile()` method now accepts structured agent objects instead of raw ID strings. This is a **compile-time breaking change** for any code that implements or calls `AgentProvisioner` directly.

  **Why**: The new `slug` field enables PVC name templates to use a human-readable agent slug instead of the raw agent ID, supporting custom PVC naming conventions (e.g. per-client storage naming).

  **Migration**: callers passing a `string[]` must change to `agents.map(id => ({ id }))`. The `slug` field is optional — existing callers that do not need custom PVC naming can omit it.

  ```ts
  // Before
  await provisioner.reconcile(["agent-id-1", "agent-id-2"]);

  // After
  await provisioner.reconcile([{ id: "agent-id-1" }, { id: "agent-id-2" }]);

  // With optional slug for custom PVC naming
  await provisioner.reconcile([{ id: "agent-id-1", slug: "my-agent" }]);
  ```

- **`ReconcileResult` now includes `updated: string[]` field**: In v4.30.0, the return type of `reconcile()` was extended to include a new `updated` field tracking agent IDs whose Deployments were already running but had stale images that were patched to the current version. This is **backward compatible** — code that only reads `recreated` and `orphans` fields will continue to work. The complete return shape is now:

  ```ts
  {
    recreated: string[];      // Deployments that were missing and re-provisioned
    updated: string[];        // Deployments that were patched with the current image
    orphans: string[];        // Deployments with no matching agent ID
    failed: Array<{ agentId: string; error: string }>  // Operations that failed
  }
  ```

- **`reconcile(agents, opts?: { policyOnly?: boolean })`**: the optional second parameter is **backward compatible**. `updated` now also covers drift in the Claude managed-policy wiring (the `claude-policy` volume, its `/etc/claude-code` mount, and the `shipwright.dev/claude-policy-hash` pod annotation) — including removing them when the policy is disabled. With `policyOnly: true`, existing Deployments are patched for policy drift and Anthropic federation wiring drift only; image, env, resource and tenant-label drift is ignored. `NoopAgentProvisioner` ignores the option.

- **`reconcile(agents, opts?: { policyOnly?: boolean; dryRun?: boolean })`** (perAgent identity): targets are `ReconcileTarget` objects, which may also carry `ownerEmail`, `anthropicIdentityName`, `anthropicServiceAccountId`, `anthropicFederationRuleId` and `k8sServiceAccountName` (a bare `{ id }` still works: the identity is then read from the store). `ReconcileResult` gains `migrated: string[]` (agents moved onto their own identity), `noOwner: string[]` (agents skipped for lack of an owner) and `dryRun: boolean`. Implementers of `AgentProvisioner` must return the new fields. `POST /agents/reconcile` accepts `dryRun=true` (default false).

---

## `Task.requiresHumanApproval` field removed _(RHA-1)_

**Version**: next (RHA-1)

The `Task.requiresHumanApproval` field has been removed entirely from the database schema and API layer. The field was no longer consulted by any workflow; the merge command's merge-approval logic has been simplified to a single unconditional path — human approval is no longer gated at the task level.

**What changed**:
- The `merge` command no longer reads `Task.requiresHumanApproval` when evaluating PR approval.
- The `plan-session` command no longer classifies tasks as "Type B" (requiring merge approval) — it only recognizes Type A (human-executable tasks with `hitl: true`) and neither (standard tasks).
- The merge workflow's Step 3a no longer branches on `requiresHumanApproval: true` — it proceeds directly to the self-review approval fallback path when GitHub's review decision is not APPROVED.
- In RHA-1.4, the column was dropped from the Prisma schema and the database via migration `20260811000000_drop_requires_human_approval`. The filter parameter was removed from the task-store API in RHA-1.3.

**Migration**:
- **For existing tasks**: No action required. The field is gone and has no replacement.
- **For API consumers**: Remove any code that filters by `?requiresHumanApproval=` or writes to this field. Attempts to set it via `PATCH /tasks/:id` will be silently ignored (the field no longer exists in the schema).
- **For code reading the field**: All references have been removed. The field is purely historical and has been completely eliminated from the system.

