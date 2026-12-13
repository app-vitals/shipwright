# Kubernetes Agent Runtime Provisioning Model

> How the admin service provisions agent workloads into Kubernetes when
> `agent.provisioning.enabled=true` — RBAC, ServiceAccounts, the provisioner
> env contract, provisioning values, chat-service token provisioning, and the
> task-store claim TTL constraint for a multi-agent fleet. Split out of
> [`deploy-kubernetes.md`](./deploy-kubernetes.md) to stay under the docs
> line-count threshold.

## Agent runtime provisioning model

By default the admin service runs in **Noop** mode: creating an agent
(via the admin console form at `/admin/agents/new`) or deleting one
(`DELETE /agents/:id`) only writes a database
row — no cluster access is required, and the chart renders no provisioning RBAC.
This is the safe default for any deployment that doesn't need the admin service
to spin up real agent workloads.

Setting `agent.provisioning.enabled=true` switches the admin service to the
**Kubernetes** provisioner. Then:

- Creating an agent creates a per-agent **PersistentVolumeClaim** (for persistent
  agent home storage), mints a scoped per-agent token, creates a per-agent
  **Secret** (carrying the token), and a per-agent **Deployment** (referencing
  both), in that order. In `perAgent` Anthropic identity mode the agent's own
  ServiceAccount and Anthropic identity are created between the PVC and the
  Secret (see [perAgent identity mode](#peragent-identity-mode-opt-in)). All operations are idempotent and safe to retry. **Exception:** if the agent is marked `selfHosted: true`, provisioning is skipped — the agent is expected to manage its own workload.
- `DELETE /agents/:id` runs the full `deleteAgentFully()` orchestration:
  deprovisions the agent's Kubernetes workload (Deployment, Secret, and PVC),
  removes the agent's per-agent Anthropic identity when it has one (federation
  rule, then Anthropic service account, then Kubernetes ServiceAccount; agents
  without one skip this step), revokes the agent's task-store and chat-service
  tokens, deletes its chat threads, and deletes the agent database row (last
  step, only if all other steps succeeded). Every step is idempotent and safe to retry. Deleted agents
  do not leak persistent storage.

### What the chart renders when provisioning is enabled

- A namespace-scoped **`Role`** + **`RoleBinding`** named
  `<admin>-agent-provisioner`, granting `create`, `get`, `list`, `patch`,
  `update`, and `delete` on `Deployments` (`apps`) and `create`, `get`,
  `delete` on `Secrets`, `PersistentVolumeClaims` and `ServiceAccounts` (core),
  and `create`, `get`, `list`, `patch`, `delete` on `Services` (core) and
  `NetworkPolicies` (`networking.k8s.io`) — exactly the verbs the provisioner exercises (least privilege). The scope
  depends on `agent.provisioning.namespace`:
  - **Empty (default, same-namespace provisioning):** both live in the release
    namespace.
  - **Non-empty (cross-namespace provisioning):** both live in the provisioning
    namespace, so the admin service can provision agents there. No cluster-scoped
    RBAC is rendered. The namespace must already exist before `helm install`, and
    the installing user needs permission to create a `Role` and `RoleBinding` in it
    (plus the agent `ServiceAccount`, and the Claude policy ConfigMap when enabled).
  - Either way the binding's subject is the **admin ServiceAccount** in the
    release namespace.
- A separate **agent ServiceAccount** that provisioned agent pods run as
  (distinct from the admin SA). It is rendered into the agent namespace
  (`agent.provisioning.namespace`, else the release namespace), because
  Kubernetes refuses to schedule a pod whose ServiceAccount is missing from the
  pod's own namespace.
- The provisioner env contract injected into the admin Deployment, matching
  `admin/src/main.ts` `buildProvisioner`.

### Provisioning values

```yaml
agent:
  provisioning:
    enabled: true
    namespace: ""                  # target namespace for provisioned agent resources; defaults to the admin pod's release namespace
    image:
      repository: ghcr.io/app-vitals/shipwright-agent
      tag: agent-v1.286.0                # illustrative — check charts/shipwright/values.yaml for the current pinned default
    replicas: 1                    # replicas for each provisioned agent Deployment
    serviceAccount:
      create: true
      name: ""                     # generated if empty
    apiUrl: ""                     # in-cluster admin URL handed to agents; built from the admin Service DNS if empty
    resources:
      requests:
        cpu: ""                     # e.g. "320m"; empty keeps the provisioner's own default
        memory: ""                  # e.g. "3Gi"; empty keeps the provisioner's own default
      limits:
        cpu: ""                     # tenant pods only, e.g. "2"; empty keeps the provisioner's default
        memory: ""                  # e.g. "9Gi"; empty keeps the provisioner's own default
      ephemeralStorage: ""          # e.g. "5Gi"; applied to both request and limit; empty keeps the provisioner's own default
```

These map to the admin service's provisioning env vars
(`SHIPWRIGHT_K8S_PROVISIONING`, `SHIPWRIGHT_K8S_NAMESPACE`,
`SHIPWRIGHT_AGENT_IMAGE`, `SHIPWRIGHT_AGENT_IMAGE_TAG`, `SHIPWRIGHT_AGENT_REPLICAS`,
`SHIPWRIGHT_API_URL`) — documented in full in
[`configuration-agent.md`](./configuration-agent.md#agent-provisioning-admin-service). (An
earlier `ownerReference`-based garbage-collection mechanism —
`SHIPWRIGHT_ADMIN_DEPLOYMENT_NAME`/`SHIPWRIGHT_ADMIN_DEPLOYMENT_UID`,
`adminDeploymentUid` — was removed in #593: ineffective across the
admin/agent namespace split and unsafe same-namespace, since it would
cascade-delete every provisioned agent on admin uninstall.)

The provisioned agent container's resource requests/limits can also be
overridden per field via `SHIPWRIGHT_K8S_AGENT_CPU_REQUEST`,
`SHIPWRIGHT_K8S_AGENT_MEMORY_REQUEST`, `SHIPWRIGHT_K8S_AGENT_CPU_LIMIT` (tenant pods only), `SHIPWRIGHT_K8S_AGENT_MEMORY_LIMIT`, and
`SHIPWRIGHT_K8S_AGENT_EPHEMERAL_STORAGE` — unset fields keep today's defaults
(500m cpu / 2Gi memory request / 8Gi memory limit / 4Gi ephemeral storage, no
CPU limit). See [`configuration-agent.md`](./configuration-agent.md#agent-provisioning-admin-service)
for full defaults and rationale.

Provisioned agent pods can also receive a Claude Code managed-policy file: set
`SHIPWRIGHT_K8S_AGENT_CLAUDE_POLICY_CONFIGMAP` to the name of a ConfigMap whose
`managed-settings.json` key is mounted read-only at `/etc/claude-code`, and
optionally `SHIPWRIGHT_K8S_AGENT_CLAUDE_POLICY_HASH` to roll pods when the policy
changes. Both are unset by default (no mount). The provisioner's `reconcile()`
pass also brings existing agent Deployments in line with the policy (adding or
removing the mount and hash annotation as needed). See
[`configuration-agent.md`](./configuration-agent.md#agent-provisioning-admin-service)
for details.

The chart can render that ConfigMap and inject both env vars for you via
`agent.provisioning.claudePolicy`:

```yaml
agent:
  provisioning:
    enabled: true
    claudePolicy:
      enabled: true
      settings:                    # free-form Claude Code managed settings, rendered as managed-settings.json
        permissions:
          deny: ["Bash(curl:*)"]
```

#### Example policy (opt-in)

The chart default stays **off** (`claudePolicy.enabled: false`, empty
`settings`): nothing renders until you opt in. If you want a starting point, this
block denies reads of credential paths, disallows bypass-permissions mode, and
turns off telemetry and error reporting:

```yaml
agent:
  provisioning:
    enabled: true
    claudePolicy:
      enabled: true
      settings:
        permissions:
          deny:
            - "Read(~/.ssh/**)"
            - "Read(//var/run/secrets/**)"
          disableBypassPermissionsMode: disable
        env:
          DISABLE_TELEMETRY: "1"
          DISABLE_ERROR_REPORTING: "1"
```

Tested against Claude Code **2.1.333** on one production coding agent, with the
policy mounted at `/etc/claude-code/managed-settings.json`:

- A `Read` of `~/.ssh` was refused, and `cat` of the same file through Bash was
  also refused.
- The deny rules are read-only: **writes** to `~/.ssh` are not blocked.
- **`acceptEdits` and the allow-list.** The policy held alongside
  `--permission-mode acceptEdits` and the per-agent allow-list, and the agent
  completed a chat plan session end to end (worktree, plan, task, PR) with no
  permission errors.
- Not exercised: refusal of bypass-permissions mode (the runtime only launches
  with `acceptEdits`, and a nested `claude` in the pod is not logged in), and
  outbound telemetry traffic (the env is set but traffic was not inspected).
  `/var/run/secrets` was denied but empty, since the cluster had no federation.

Remote managed settings from the Claude admin console take precedence over this
mounted file (see **Precedence** below); if you push remote managed settings,
this block does not apply. Re-verify against your own pinned Claude Code
version before relying on it.

How it behaves:

- **Values block.** `claudePolicy.enabled` (default `false`) turns the feature
  on; `claudePolicy.settings` is a free-form object rendered as pretty-printed
  JSON into the ConfigMap's single `managed-settings.json` key. With the default
  values nothing renders: no ConfigMap and no
  `SHIPWRIGHT_K8S_AGENT_CLAUDE_POLICY_*` env on admin. Rendering fails if
  `claudePolicy.enabled` is set without `agent.provisioning.enabled` or with
  empty `settings`.
- **Mount path.** The provisioner mounts the ConfigMap read-only at
  `/etc/claude-code`, so the file lands at
  `/etc/claude-code/managed-settings.json` — the system-wide path Claude Code
  reads managed policy from on Linux.
- **Read-only.** The mount is read-only and lives outside the agent's home
  PVC, so neither the agent nor a Claude run inside it can edit or remove the
  policy. Managed settings also override user and project settings, so the
  agent cannot loosen it from its own `settings.json`.
- **Automatic rollout.** `SHIPWRIGHT_K8S_AGENT_CLAUDE_POLICY_HASH` is the
  sha256 of the rendered JSON. Because it is an env var on the admin
  Deployment, changing any `settings` value (or toggling `enabled`) restarts
  admin on `helm upgrade`. On startup admin runs a policy-only reconcile across
  every managed (non-self-hosted) agent, patching only the policy volume, mount
  and `shipwright.dev/claude-policy-hash` pod annotation, plus the Anthropic
  federation wiring when federation is configured. Only agents whose policy or
  federation wiring actually drifted roll; disabling the policy removes the mount from
  existing agents the same way.
- **Agent pods only.** The policy is mounted only into provisioned agent pods.
  Admin, task-store, chat, metrics and mcp-server pods never receive it, and
  self-hosted agents (which manage their own workloads) are not touched.
- **Namespace.** The ConfigMap is rendered into `agent.provisioning.namespace`
  (else the release namespace), next to the agent pods that mount it. The chart
  does not create a separate agent namespace — when
  `agent.provisioning.namespace` is set, that namespace must already exist
  before `helm install`/`helm upgrade`, or the ConfigMap fails to apply.
- **Precedence.** Claude Code managed settings delivered remotely (via the
  Claude admin console) take precedence over a local
  `managed-settings.json`. If your organization already pushes remote managed
  settings, the file from this chart does not apply; use one mechanism or the
  other.

Provisioned agent pods can also authenticate to Anthropic with Workload
Identity Federation instead of a long-lived key: set
`SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_RULE_ID` together with
`SHIPWRIGHT_K8S_AGENT_SERVICE_ACCOUNT`,
`SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_ORGANIZATION_ID` and
`SHIPWRIGHT_K8S_AGENT_ANTHROPIC_FEDERATION_SERVICE_ACCOUNT_ID` on admin. Pods
then run as that ServiceAccount with a projected token (audience
`https://api.anthropic.com`, 600s by default) mounted read-only at
`/var/run/secrets/anthropic.com/token`, plus the `ANTHROPIC_*` federation env.
It is off by default (manifest unchanged); a partial config fails admin
startup, and the startup policy-only reconcile adds or removes the wiring on
existing agents. See
[`configuration-agent.md`](./configuration-agent.md#agent-provisioning-admin-service).

When moving an existing deployment to federation, clean the stored credentials with the one-off `POST /agents/federation/strip-credentials` migration (dry run by default); see [`agent-api.md`](./platform/agent-api.md#environment-variables).

The chart injects these for you via `agent.provisioning.anthropicFederation`:

```yaml
agent:
  provisioning:
    enabled: true
    serviceAccount:
      create: true                 # or create: false with an existing name
    anthropicFederation:
      enabled: true
      federationRuleId: "<rule-id>"
      organizationId: "<organization-id>"
      serviceAccountId: "<service-account-id>"
      workspaceId: ""              # optional
      audience: https://api.anthropic.com
      tokenExpirationSeconds: 600  # 600 to 3600
```

`SHIPWRIGHT_K8S_AGENT_SERVICE_ACCOUNT` is set to the agent ServiceAccount
(`agent.provisioning.serviceAccount`), and the projected token's subject is
that ServiceAccount, so the federation rule must trust it. With the default
values nothing is injected. Rendering fails if `anthropicFederation.enabled` is
set without `agent.provisioning.enabled`, with an empty `federationRuleId`,
`organizationId` or `serviceAccountId`, or with no agent ServiceAccount
(`serviceAccount.create=false` and an empty `serviceAccount.name`, which would
otherwise fall back to the namespace `default` ServiceAccount).

#### Which identity mode to choose

`anthropicFederation.identityMode` is `shared` by default. Pick it by the
trade-off, which runs in both directions:

- **`perAgent`** gives per-agent usage attribution (each agent's usage is
  reported under its own Anthropic service account) and a smaller blast radius
  (one pod's token carries only that agent's access). The cost is an org-admin
  bootstrap credential held by the admin pod, plus one-time provider setup
  (see [perAgent identity mode](#peragent-identity-mode-opt-in)).
- **`shared`** is simpler and holds no org-admin credential anywhere in the
  cluster. The cost is that usage cannot be attributed to an individual agent,
  and a token from any one agent pod carries the shared identity's full access.

Leave the default unless you need attribution or tighter isolation.

#### perAgent identity mode (opt-in)

Set `anthropicFederation.identityMode: perAgent` to give each agent its own
identity instead of the shared one. perAgent mode requires `agent.provisioning.enabled`,
`organizationId`, `issuerId` (this cluster's Anthropic issuer ID) and
`adminFederation.ruleId` / `adminFederation.serviceAccountId` (the org:admin
bootstrap rule and service account the admin pod uses to sign in to the Admin
API). `federationRuleId`, `serviceAccountId` and the agent ServiceAccount are
not required. `nameSuffix` (`^[a-z0-9-]*$`) is appended to per-agent names. In
this mode the admin pod gets its own projected token at
`/var/run/secrets/anthropic.com/token` plus `ANTHROPIC_IDENTITY_TOKEN_FILE`,
`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`,
`ANTHROPIC_SERVICE_ACCOUNT_ID` (and `ANTHROPIC_WORKSPACE_ID` when set). The
default `shared` mode renders none of this. Admin startup fails if the admin
pod's own sign-in env (`ANTHROPIC_IDENTITY_TOKEN_FILE`,
`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`) is missing.

```yaml
agent:
  provisioning:
    enabled: true
    anthropicFederation:
      enabled: true
      identityMode: perAgent
      organizationId: "<organization-id>"
      issuerId: "<issuer-id>"          # this cluster's OIDC issuer in Anthropic
      nameSuffix: ""                   # e.g. "staging"; ^[a-z0-9-]*$
      workspaceId: ""                  # optional
      adminFederation:
        ruleId: "<bootstrap-rule-id>"
        serviceAccountId: "<bootstrap-service-account-id>"
      audience: https://api.anthropic.com
      tokenExpirationSeconds: 600
```

##### Bootstrap rule

Before enabling perAgent, an org admin does this one-time setup in Anthropic:

1. Register this cluster's OIDC issuer. Its ID is `issuerId`.
2. Create one Anthropic service account for the admin service. Its ID is
   `adminFederation.serviceAccountId`.
3. Create a federation rule bound to that service account, with the `org:admin`
   scope, on that issuer. Its ID is `adminFederation.ruleId`. Its subject must
   match exactly `system:serviceaccount:<release namespace>:<admin
   ServiceAccount>`, where the admin ServiceAccount is
   `admin.serviceAccount.name`, or the admin fullname when
   `admin.serviceAccount.create` is true. Its audience is
   `anthropicFederation.audience`.

The admin pod gets a projected token with that audience and uses it to sign in
to the Anthropic Admin API. That sign-in is what creates and archives the
per-agent service accounts and federation rules. The per-agent rules have the
`workspace:inference` scope only; the `org:admin` rule is used only by the admin
pod. Treat the bootstrap rule as privileged and keep its subject exact.

Provisioning a new agent in perAgent mode runs, in order:

1. the PVC;
2. a Kubernetes ServiceAccount with the same name as the agent's Deployment;
3. an Anthropic service account named after the agent's owner (see
   [Naming](#naming)), added to `workspaceId` when one is set;
4. a federation rule with the same name, on this cluster's `issuerId`, that
   matches exactly the subject `system:serviceaccount:<agent namespace>:<sa>`
   and the agent token audience, with scope `workspace:inference` and a 600s
   token lifetime;
5. the Secret, then the Deployment, which runs as that ServiceAccount and gets
   that agent's own `ANTHROPIC_FEDERATION_RULE_ID` and
   `ANTHROPIC_SERVICE_ACCOUNT_ID`.

Each ID (`k8sServiceAccountName`, `anthropicServiceAccountId`,
`anthropicFederationRuleId`) is saved on the agent row right after it is
created. A retry reuses saved IDs, so it creates no duplicates. When a create
conflicts because an earlier ID write was lost, the existing service account or
rule is found by name and saved. If a later step fails, the steps this attempt
completed are undone on a best-effort basis, in reverse order: the Secret
(with its tokens), the rule (archived), the Anthropic service account
(archived) and the ServiceAccount (deleted), and their IDs are cleared. The PVC
is never rolled back. An agent with no owner email fails with a clear error
before anything is created.

##### Naming

The Anthropic service account and its federation rule share one name, saved as
the agent's `anthropicIdentityName`. The name is built in this order:

- the owner email's local part (before the last `@`), without any `+tag`,
  lowercased, with each run of characters outside `[a-z0-9]` replaced by one
  `-`, and leading and trailing `-` trimmed;
- then `-a{n}`, where `n` is the next free number for that owner (the first
  agent is `a1`, the second `a2`, and so on);
- then `-<nameSuffix>` when `nameSuffix` is set.

For example, `jane.doe+bot@example.com` becomes `jane-doe-a1`, or
`jane-doe-a1-staging` with `nameSuffix: staging`. Names match `^[a-z0-9-]+$`,
are at most 255 characters (the base is truncated to fit) and are unique.

Set `nameSuffix` when several clusters share one Anthropic organization, so
their names do not collide. The domain is dropped, so a name identifies the
owner only loosely. For the exact owner, read the agent record (see the
[IT runbook](./platform/anthropic-usage-by-agent.md)).

##### Migrating existing agents

Existing agents are moved by reconcile. A full reconcile
(`POST /agents/reconcile`) gives each existing agent that has an owner but no
identity of its own the same identity steps as above, then patches its
Deployment off the shared ServiceAccount: `serviceAccountName`, the projected
token volume and the federation env (`ANTHROPIC_FEDERATION_RULE_ID`,
`ANTHROPIC_SERVICE_ACCOUNT_ID`, ...). The moved agents are listed in
`migrated`. An agent that already moved is not created or patched again, so
re-running is safe, and a failed move keeps the IDs it saved and is retried on
the next run. Agents with no owner are listed in `noOwner`, left as they are,
and are not counted as failures; set an owner and reconcile again.

Run `POST /agents/reconcile?dryRun=true` first to see what would change:
nothing is created in Anthropic or Kubernetes, nothing is saved and no
Deployment is patched, and the response lists the agents that would be
recreated, updated and moved (`dryRun: true`). The startup reconcile is
policy-only: it never creates identities on a boot, it only corrects the wiring
of agents that already have one.

To move a cluster from `shared` to `perAgent`:

1. Do the [bootstrap setup](#bootstrap-rule).
2. Make sure every agent has an owner (`ownerEmail`; `GET /agents/:id` shows
   it). Agents without one are listed in `noOwner`.
3. Run `POST /agents/reconcile?dryRun=true` (dry run is manual only) and
   review the result.
4. Run `helm upgrade` with `identityMode: perAgent`, the values above and the
   [reconcile hook](#reconcile-on-upgrade-opt-in) with
   `reconcileOnUpgrade.allowIdentityMoves: true`. The hook runs the full
   reconcile after the upgrade. Check `migrated` and `noOwner` in the Job log.
   Set owners and upgrade again until `noOwner` is empty.
5. Once every agent has moved, no agent uses the shared federation rule or the
   shared service account. Archive them in Anthropic.

Deleting an agent removes its Anthropic identity as part of
`DELETE /agents/:id` (see above). If that removal fails, the agent row is kept
and the checklist names the identity pieces still live.

To attribute Anthropic usage to agents and owners, see
[Anthropic usage by agent](./platform/anthropic-usage-by-agent.md).

### Reconcile on upgrade (opt-in)

Admin's startup reconcile is policy-only. To also bring agent Deployments in
line with a new admin image or config after each upgrade, enable the hook:

```yaml
agent:
  provisioning:
    enabled: true
    reconcileOnUpgrade:
      enabled: true
      adminApiKey:
        existingSecret: shipwright-reconcile-key
        key: api-key
```

It is off by default. When on, the chart renders one Job as a Helm
`post-install,post-upgrade` hook and an Argo CD `PostSync` hook. The Job waits
up to `readinessTimeoutSeconds` (300) for admin `/health/ready`, then calls
`POST /agents/reconcile` with the bearer key. It exits non-zero on 401/403, any
other non-2xx, or a non-empty `failed[]`, and prints the response so the Job log
shows `recreated`, `updated`, `migrated`, `noOwner`, `orphans` and `failed`.
`activeDeadlineSeconds` (600) caps the run. Requires
`agent.provisioning.enabled=true`.

`reconcileOnUpgrade.failurePolicy` controls what a failed reconcile does to the
release. The default `fail` exits non-zero, which fails the hook. Set `ignore`
to let the upgrade proceed anyway: every failure path (health timeout, curl not
completing, 401/403, other non-2xx, non-empty `failed[]`, missing `failed[]`)
still logs the `ERROR` line and prints the response, then the Job exits 0 with
a `WARNING` line. A failed reconcile is then only visible in the Job log, so
use `ignore` only if you monitor that log. To keep that log available, `ignore`
drops the `hook-succeeded` / `HookSucceeded` delete policy: the Job and pod are
kept after they exit 0 and are only replaced by the next hook run
(`before-hook-creation` / `BeforeHookCreation`). `ignore` only covers failures
detected inside the script: a missing admin key Secret, an image pull error, or
the Job hitting `activeDeadlineSeconds` (`DeadlineExceeded`) still fails the hook.
The health poll and the reconcile POST use curl timeouts (5s and 120s) so a hung
admin is reported by the script rather than running into the deadline.

Helm installs need `helm upgrade --install --wait` so the post-install/post-upgrade
hook only runs after the rollout completes. Without `--wait` the hook can reach the
old admin pod (a race gap). Argo CD `PostSync` needs nothing extra.

```yaml
agent:
  provisioning:
    reconcileOnUpgrade:
      failurePolicy: ignore   # default: fail
```

Create the admin API key first. Add an entry with scope `*` to the admin's
`SHIPWRIGHT_ADMIN_API_KEYS` registry (`name:token:scope`), then store the bare
token in a Secret in the release namespace:

```bash
kubectl -n shipwright create secret generic shipwright-reconcile-key \
  --from-literal=api-key="$(openssl rand -hex 32)"
# add "reconcile:<that token>:*" to SHIPWRIGHT_ADMIN_API_KEYS
```

In `perAgent` identity mode the full reconcile moves every existing owned
agent onto a per-agent identity, so the chart refuses to render the Job unless
`reconcileOnUpgrade.allowIdentityMoves: true` (see
[Migrating existing agents](#migrating-existing-agents)).

Reconcile patches each agent's pod template and never sets `replicas`, so an
agent scaled down to zero stays at zero. Replicas are only applied when a
Deployment is created or recreated.

### Chat service provisioning (opt-in)

By default the admin service **does not** mint chat-service tokens — provisioned agents carry no chat-service credentials. Per-agent chat-service token provisioning at agent-creation time is enabled the same way the admin console's Chat tab is: via the top-level `chat.enabled` + `chat.adminToken.existingSecret` chart values described in [Chat service (opt-in)](./deploy-kubernetes-networking.md#chat-service-opt-in) — there is no separate `agent.provisioning.chatService.*` value block.

When `chat.enabled=true` and `chat.adminToken.existingSecret` is set, the chart injects `SHIPWRIGHT_CHAT_SERVICE_URL` and `SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN` into the admin Deployment. With those present, the provisioner mints a scoped per-agent token when an agent is created, stores it in the agent Secret (key `chat-service-token`), and injects it into the agent Deployment as `SHIPWRIGHT_CHAT_SERVICE_TOKEN` (via `secretKeyRef`). On agent deletion the token is revoked via `DELETE /tokens/:id`. When the admin token wiring is absent, chat-service token provisioning is disabled and agents carry no chat-service credentials.

### Task-store claim TTL and the agent fleet

Task-store and the agent are separate deployables with independent env surfaces. When provisioning a **fleet of N agents sharing one task-store**, each agent can have its own `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` (the hard ceiling timeout, defaulting to 1 hour — a backstop; see `SHIPWRIGHT_CLAUDE_IDLE_TIMEOUT_MS` for the primary, idle-reset timeout), configured per-agent via the admin service's `POST`/`PATCH /agents/:id/envs` endpoints. Task-store itself has a single `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS` (the claim reaping timeout, defaulting to 65 minutes) that gates how long a claim remains valid without a heartbeat.

To prevent claims from being reaped mid-session when long-running agents approach their session timeout, `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS` must exceed the **maximum** `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` across all provisioned agents, plus the standard 5-minute buffer. Task-store has a startup check (`checkClaimTtlBuffer` in `task-store/src/claim-ttl-buffer-check.ts`) that validates this constraint: the chart ships `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` set to 3600000 ms (1 hour, matching the agent's default ceiling from CSU-1.2) in task-store's env by default. If you are provisioning a **multi-agent fleet** where agents have different timeouts, raise this value to the **maximum** `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` across your entire fleet (via `taskStore.extraEnv` in the chart), and if the resolved claim TTL is insufficient, task-store will `console.warn` at startup with both values and a suggested minimum TTL. The check is purely a warning — it does not block startup — so you can deploy and adjust the TTL upward to resolve it. When the configured claim TTL is insufficient, the warning message includes both the current TTL and the recommended minimum. See [`configuration-agent.md`](./configuration-agent.md#server) for the full `SHIPWRIGHT_TASK_STORE_CLAIM_TTL_MS` and `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` variable descriptions and defaults.

**Caveat for existing `taskStore.extraEnv` overrides:** Helm replaces array-typed values wholesale rather than merging them. If your deployment already sets `taskStore.extraEnv` (e.g. for the `SHIPWRIGHT_TASK_STORE_AGENTS_URL`/`AGENTS_API_KEY` scope-resolver wiring), upgrading to a chart version that ships this new `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` default will silently drop it — your override entirely replaces the chart's default list, with no warning. Re-add the `SHIPWRIGHT_CLAUDE_TIMEOUT_MS` entry to your own `taskStore.extraEnv` override yourself after upgrading.

