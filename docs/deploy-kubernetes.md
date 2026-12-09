# Deploying to Kubernetes

> How to deploy the Shipwright services (admin, metrics, agent, task-store, chat, and
> MCP server) to Kubernetes with the `shipwright` Helm chart. Covers authentication
> modes and the cross-cutting concerns shared by every deployment target. For the
> networking model (`networking.type` modes, exposing the task-store externally, and
> the opt-in chat/MCP server services) — see
> [`deploy-kubernetes-networking.md`](./deploy-kubernetes-networking.md). For agent
> runtime provisioning (RBAC, the provisioner env contract, provisioning values) —
> see [`deploy-kubernetes-provisioning.md`](./deploy-kubernetes-provisioning.md). For
> the four end-to-end provider walkthroughs — GKE (Gateway API +
> cert-manager), EKS (ALB + cert-manager), Traefik (ingress + cert-manager), and
> cloud-native (any cluster) — see
> [`deploy-kubernetes-providers.md`](./deploy-kubernetes-providers.md). For optional
> feature add-ons (agent voice, Web Push, bringing your own PostgreSQL, bundled
> ingress/cert-manager) — see [`deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md).

The chart lives at [`charts/shipwright`](../charts/shipwright) and is also
published to a Helm repo on every service release and chart change (see
[`helm-repo.md`](./helm-repo.md)). It packages the admin (port **3001**), metrics
(port **3460**), agent (port **3000**), task-store (port **3000**), optional chat
(port **3000**), and optional MCP server (port **3010**) services plus optional bundled
dependencies (PostgreSQL, ingress-nginx, Traefik, cert-manager), with defaults sized for a small cluster
throughout. Task-store, chat, MCP server, and all bundled dependencies are disabled by default;
the agent is provisioned dynamically when `agent.provisioning.enabled=true` is set.

This guide covers authentication modes directly, and points to companion docs for
the rest of the cross-cutting concerns shared by every deployment target:

- [Networking model](#networking-model) — `networking.type` modes, exposing the task-store externally, and the opt-in chat/MCP server services live in a companion doc
- [Cloud provider guides](#cloud-provider-guides) — GKE, EKS, Traefik, and cloud-native walkthroughs live in a companion doc
- [Agent runtime provisioning model](#agent-runtime-provisioning-model) — RBAC, the provisioner env contract, and provisioning values live in a companion doc
- [Authentication modes](#authentication-modes)
- [Optional add-ons](#optional-add-ons) — agent voice, Web Push, bringing your own PostgreSQL, and bundled ingress/cert-manager live in a companion doc

> Two install paths are interchangeable below. Install from the local chart
> source (`charts/shipwright`) when working in this repo, or from the published
> Helm repo (`shipwright/shipwright`) once you've run
> `helm repo add shipwright https://app-vitals.github.io/shipwright`. The values
> are identical either way.

---

## Networking model

The full networking model — `networking.type` modes, exposing the task-store
externally, and the opt-in chat and MCP server services — lives in a companion
doc: [`deploy-kubernetes-networking.md`](./deploy-kubernetes-networking.md).

---

## Cloud provider guides

Four end-to-end deployment walkthroughs — covering GKE
(Gateway API + cert-manager), EKS (ALB ingress + cert-manager), Traefik
(ingress + cert-manager, any cluster), and cloud-native (any cluster, no
pre-installed ingress controller or cert-manager required) — live in a
companion doc: [`deploy-kubernetes-providers.md`](./deploy-kubernetes-providers.md).
The cross-cutting concerns in the rest of this guide (the networking model,
agent runtime provisioning, and authentication modes below), plus the optional
add-ons covered in [`deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md)
(agent voice, Web Push, bringing your own PostgreSQL, and the bundled
ingress-controller/cert-manager subcharts), apply to all five.

---

## Agent runtime provisioning model

The full agent runtime provisioning model — RBAC, ServiceAccounts, the
provisioner env contract, provisioning values, chat-service token
provisioning, and the task-store claim TTL constraint for a multi-agent fleet
— lives in a companion doc:
[`deploy-kubernetes-provisioning.md`](./deploy-kubernetes-provisioning.md).

---

## Authentication modes

The admin service's `auth.mode` selects how users authenticate to the admin UI.

### `auth.mode=open` — dev auth (default)

Sets `ADMIN_DEV_AUTH=true` and `NODE_ENV=development`: a working UI with **no
real authentication**. Anyone who can reach the service is authenticated. This is
the dev default. The explicit `NODE_ENV=development` matters — the admin
image bakes `NODE_ENV=production`, which hard-blocks the dev-auth path unless the
deployment overrides it.

> ⚠️ **Security warning — do not expose `auth.mode=open` publicly.** It performs
> no authentication: any client that can reach the admin service is treated as a
> logged-in user. Use it only on a local cluster or behind a private network you
> fully control. For any internet-reachable deployment, use `auth.mode=google`.

`auth.mode=none` is an alias of `open` and gets the same guard. The chart refuses
to render `open`/`none` when the install is publicly exposed: `networking.type`
set to `ingress`, `gateway` or `LoadBalancer`, or `admin.service.type=LoadBalancer`.
The render fails unless you set `auth.allowInsecure: true`, which is an explicit
acknowledgement that the network is one you control. Leave it `false` (the
default) for any public install.

### `auth.mode=google` — Google OAuth (production)

Sets `NODE_ENV=production` (which also hard-blocks the dev-only escapes like
`ADMIN_DEV_AUTH`) and enables real Google OAuth.
Requires:

```yaml
auth:
  mode: google
  google:
    clientId: <your-oauth-client-id>
    clientSecret: <your-oauth-client-secret>      # stored in the chart-managed admin Secret
    allowedEmails: you@your-domain.example,teammate@your-domain.example   # comma-separated allow-list
```

Only emails on `allowedEmails` may sign in. The client secret is kept in the
chart-managed admin Secret, never in plaintext Deployment env. This is the
required mode for the [GKE](./deploy-kubernetes-providers.md#gke-gateway-api--cert-manager)
and [EKS](./deploy-kubernetes-providers.md#eks-alb-ingress--cert-manager) targets
in the provider guides.

### `auth.mode=okta` — Okta OIDC (production)

> ⚠️ **Not usable yet.** The chart sets `NODE_ENV=production` for this mode, which blocks
> dev auth, but the admin app has no Okta login handler for it, so there is no working
> sign-in path. Use `auth.mode=google` instead (or `open` on a network you control).

The description below is the intended Okta design, kept for when application-side Okta
support ships. Okta is an optional alternative to Google OAuth; both providers can be
configured simultaneously (see below for how sign-in works when both are enabled).
Requires:

```yaml
auth:
  mode: okta
  okta:
    issuer: https://your-org.okta.com/oauth2/default
    clientId: <your-okta-client-id>
    clientSecret: <your-okta-client-secret>      # stored in the chart-managed admin Secret
    allowedEmails: you@your-domain.example,teammate@your-domain.example   # comma-separated allow-list
```

Only emails on `allowedEmails` may sign in. The client secret is kept in the
chart-managed admin Secret, never in plaintext Deployment env. Okta sign-in is
available at `/admin/auth/okta`. When `OKTA_ISSUER`, `OKTA_CLIENT_ID`, and
`OKTA_CLIENT_SECRET` are set, the login page (`/admin/login`) renders a "Sign in
with Okta" button alongside the Google sign-in button. The login page shows only
the providers that are configured (Google requires `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`); with none configured it shows a misconfiguration
notice instead of buttons.

---

## Admin feature flags

The admin service supports several optional feature flags that gate functionality:

- **`admin.ask.enabled`** — Agent ask feature (`SHIPWRIGHT_AGENT_ASK_ENABLED`). Defaults to `false`. When enabled, also configure `admin.ask.allowlist` with `fromAgentId>toAgentId` pairs (e.g., `[agent-a>agent-b]`); empty means no agent may ask any agent.
- **`admin.chatCredentialMint.enabled`** — Chat credential minting (`SHIPWRIGHT_CHAT_TOKEN_MINT_ENABLED`). Defaults to `false`.
- **`admin.doc.enabled`** — Admin documentation feature (`SHIPWRIGHT_ADMIN_DOC_ENABLED`). Defaults to `false`.
- **`admin.podServiceAccount.enabled`** — Pod ServiceAccount flag (`SHIPWRIGHT_K8S_AGENT_POD_SERVICE_ACCOUNT_ENABLED`). Defaults to `false`.
- **`admin.cronRunNow.enabled`** — Cron run-now route (`SHIPWRIGHT_CRON_RUN_NOW_ENABLED`). Defaults to `false`.
- **`admin.templateSeed`** — Default marketplaces (`{name, source, ref?}`) and plugins (`plugin@marketplace`) seeded into the admin on each boot, rendered as `SHIPWRIGHT_TEMPLATE_SEED` JSON. An explicit empty list clears seeded items. Defaults to `{}` (nothing rendered).
- **`admin.repoAccessCheck.enabled`** — Agent repo-access check (`SHIPWRIGHT_AGENT_REPO_ACCESS_CHECK_ENABLED`). Defaults to `false`.

Example:

```yaml
admin:
  ask:
    enabled: true
    allowlist:
      - agent-a>agent-b
      - agent-b>agent-c
  chatCredentialMint:
    enabled: true
  doc:
    enabled: false
  podServiceAccount:
    enabled: false
```

---

## Metrics pod resources and probes

The metrics dashboard pod defaults to `100m`/`128Mi` requests and `1000m`/`512Mi`
limits (`metrics.resources`), so a slow dashboard request is not CPU-throttled into
a failed probe. Probe timings are chart values; the probe path
(`<metrics.provider.basePath>/health`) and port (`3460`) stay set by the template.

| Value | Default |
|-------|---------|
| `metrics.livenessProbe.initialDelaySeconds` | `10` |
| `metrics.livenessProbe.periodSeconds` | `15` |
| `metrics.livenessProbe.timeoutSeconds` | `5` |
| `metrics.livenessProbe.failureThreshold` | `6` |
| `metrics.readinessProbe.initialDelaySeconds` | `5` |
| `metrics.readinessProbe.periodSeconds` | `10` |
| `metrics.readinessProbe.timeoutSeconds` | `5` |
| `metrics.readinessProbe.failureThreshold` | `3` |

---

## Optional add-ons

Beyond the core deploy concerns above, the chart supports several optional,
deploy-time feature add-ons — agent voice (STT/TTS), Web Push notifications,
bringing your own PostgreSQL, and the bundled ingress-controller/cert-manager
subcharts. These are documented in a companion doc:
[`deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md).

---

## See also

- [`deploy-kubernetes-networking.md`](./deploy-kubernetes-networking.md) — the full networking model: `networking.type` modes, exposing the task-store externally, and the opt-in chat and MCP server services, and the tenant agent NetworkPolicy (`selfServe.networkPolicy.enabled`; requires a CNI that enforces NetworkPolicy).
- [`deploy-kubernetes-provisioning.md`](./deploy-kubernetes-provisioning.md) — the full agent runtime provisioning model: RBAC, the provisioner env contract, provisioning values, and the task-store claim TTL constraint.
- [`deploy-kubernetes-addons.md`](./deploy-kubernetes-addons.md) — optional add-ons: agent voice, Web Push notifications, bringing your own PostgreSQL, and bundled ingress-controllers/cert-manager.
- [`helm-repo.md`](./helm-repo.md) — installing from the published Helm repo and how publishing is triggered.
- [`charts/shipwright/README.md`](../charts/shipwright/README.md) — the chart's own README: full values table, versioning, and the Bitnami fallback.
- [`configuration.md`](./configuration.md) — every env var, including the agent-provisioning and auth-mode vars.
- [`architecture.md`](./architecture.md) — the four-artifact (plugin / metrics / agent / task-store) design.
