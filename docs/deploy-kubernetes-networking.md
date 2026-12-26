# Kubernetes Networking Model

> How the `shipwright` Helm chart exposes its services — `networking.type` modes,
> optionally exposing the task-store externally, and the opt-in chat and MCP
> server services. Split out of [`deploy-kubernetes.md`](./deploy-kubernetes.md)
> to stay under the docs line-count threshold.

## Networking model

`networking.type` selects how the services are exposed. The admin UI/API is
served at `/` and the metrics dashboard at `/dashboard`, on a single host:

| `networking.type` | What renders | Typical target |
|---|---|---|
| `ClusterIP` | Services only; reach via `kubectl port-forward` | Default; any cluster |
| `NodePort` | NodePort Services | Bare-metal / kind |
| `LoadBalancer` | LoadBalancer Services | Cloud L4 LB |
| `ingress` | An `Ingress` routing `/dashboard` → metrics, `/` → admin | NGINX ingress, EKS (ALB), or any cluster with Traefik |
| `gateway` | A Gateway API `Gateway` + `HTTPRoute`s | GKE (managed L7) |

`ingress` and `gateway` are mutually exclusive — only one of the two is ever
rendered. TLS via cert-manager (`tls.certManager.enabled`) applies to **both**
the gateway and ingress paths (see the [GKE](./deploy-kubernetes-providers.md#gke-gateway-api--cert-manager)
and [EKS](./deploy-kubernetes-providers.md#eks-alb-ingress--cert-manager) sections in the provider guides for details on how each
implements it). On the ingress path, cert-manager is integrated via the
ingress-shim annotation mechanism rather than a chart-rendered Certificate.

### Exposing the task-store externally (opt-in)

By default the task-store Service is `ClusterIP`-only and has no external route —
reachable only inside the cluster. To make it reachable from outside (e.g. for a
local/self-hosted agent holding a scoped token), set:

```bash
--set taskStore.enabled=true --set taskStore.expose.enabled=true
```

This adds a `/task-store` path on the existing host (no extra DNS/cert work):

- **gateway**: an `HTTPRoute` on `/task-store` with a `URLRewrite`
  (`ReplacePrefixMatch: /`) filter, attached to the same `Gateway` (and the
  `https` listener when cert-manager is enabled).
- **ingress**: a `/task-store(/|$)(.*)` path plus the
  `nginx.ingress.kubernetes.io/rewrite-target: /$2` annotation.

Both **strip the `/task-store` prefix** before traffic reaches the Service (the
app serves `/tasks`, `/tokens`, `/prs`, `/health`, and `/health/ready` at root). Reach it at
`https://<host>/task-store`. Requires `taskStore.enabled=true`; the prefix is
configurable via `taskStore.expose.pathPrefix`.

> **ALB caveat:** AWS ALB ingress does **not** support the
> `nginx.ingress.kubernetes.io/rewrite-target` annotation. On EKS/ALB, configure
> path rewriting via ALB actions (`alb.ingress.kubernetes.io/actions.*`) or
> expose the task-store on a dedicated host instead.
>
> **Traefik caveat:** Traefik uses a `StripPrefix` middleware instead of a
> rewrite-target annotation. The chart renders this middleware automatically
> when `networking.ingress.controller=traefik` and `taskStore.expose.enabled=true`
> (see `templates/ingress-traefik-middleware.yaml`); no manual annotation work is needed.

### Chat service (opt-in)

The optional chat service (the platform-hosted `agent-chat` image) manages web chat threads, messages, and
scoped agent tokens. By default it is **disabled** (`chat.enabled=false`) — purely
additive and safe to deploy without. To enable it:

```bash
--set chat.enabled=true
```

The chat service requires:

- **A dedicated Postgres database** via `DATABASE_URL_SHIPWRIGHT_CHAT` (read from
  a Kubernetes Secret, not bundled in the chart). The chart's `chat-deployment.yaml`
  injects it via `secretKeyRef` pointing at the Secret named by
  `chat.database.existingSecret` (default: `shipwright-secrets`). **Must be
  separate** from the admin and task-store databases — the schema forbids sharing
  a database connection.
- **Admin-token wiring** (`chat.adminToken`) to light up the admin console's
  Chat tab (`/admin/chat`). Without it the tab renders "Chat service not
  configured". Leave `chat.adminToken.existingSecret` unset and the chart
  **generates the token for you**, into its own chart-managed chat Secret
  (reused across `helm upgrade` via the same `lookup`-based idiom as the
  auto-generated DB secrets above — nothing to create by hand):

```bash
helm upgrade shipwright charts/shipwright --set chat.enabled=true
```

  To supply your own token instead, add a raw one to a Secret (key
  `SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN` by default), then point
  `chat.adminToken.existingSecret` at it:

```bash
kubectl -n shipwright patch secret shipwright-secrets --type merge \
  -p "{\"stringData\":{\"SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN\":\"$(openssl rand -hex 32)\"}}"
```

```bash
helm upgrade shipwright charts/shipwright \
  --set chat.enabled=true \
  --set chat.adminToken.existingSecret=shipwright-secrets
```

  Either way, the chart injects the **same raw token** into both sides: the
  chat container gets it as `CHAT_SEED_ADMIN_TOKEN` (the service upserts the
  SHA-256 hash into its DB at every boot — idempotent), and the admin
  container gets it as `SHIPWRIGHT_CHAT_SERVICE_ADMIN_TOKEN` plus
  `SHIPWRIGHT_CHAT_SERVICE_URL` pointing at the in-cluster chat Service. This
  also enables per-agent chat-token minting during agent provisioning, which
  injects `SHIPWRIGHT_CHAT_SERVICE_URL`/`SHIPWRIGHT_CHAT_SERVICE_TOKEN` into
  each provisioned agent pod so its chat poll loop starts. Agents provisioned
  **before** this wiring existed need a re-provision to pick up the chat env.
- **Optional agent scope resolution:** when agents create chat tokens, the chat
  service can query which repos a token may access. Pass these via `chat.extraEnv`
  so they land in the chat container (not admin):

```bash
--set chat.enabled=true \
  --set-string 'chat.extraEnv[0].name=SHIPWRIGHT_CHAT_AGENTS_URL' \
  --set-string 'chat.extraEnv[0].value=http://admin:3001' \
  --set-string 'chat.extraEnv[1].name=SHIPWRIGHT_CHAT_AGENTS_API_KEY' \
  --set-string 'chat.extraEnv[1].value=<api-key>'
```

The chat service runs as a standalone `Deployment` (one pod by default) listening
on port **3000**. By default the Service is `ClusterIP`-only and has no external
route — reachable only from within the cluster (e.g. by agents over the internal
network). No ingress path or external exposure is provided — chat is typically
accessed via the agent's internal network, not the public host.

See [configuration-agent.md](./configuration-agent.md#metrics--admin--chat--task-store-services)
for the full list of chat service env vars and their defaults.

### MCP server (opt-in)

The optional MCP server (`@shipwright/mcp-server`) serves a hand-written registry of
read-only tools, plus the opt-in [chat tools](#mcp-chat-tools-opt-in), over the [Model Context Protocol](https://modelcontextprotocol.io/) (a
stateless HTTP transport), for remote MCP clients such as Claude Desktop custom
connectors. The registry currently exposes identity tools (`whoami`, `accounts_list`),
session, task, pull-request, metrics, adherence, Perfect PR and review-finding tools; see the
generated [mcp-tools.md](./mcp-tools.md) for the full list and the questions each answers. By
default it is **disabled** (`mcpServer.enabled=false`) — purely additive and safe to deploy
without. To enable it:

```bash
--set mcpServer.enabled=true --set mcpServer.taskStoreUrl=http://shipwright-task-store:3000
```

The MCP server requires:

- **A task-store to read from** (either this chart's own task-store component or external).
  Set via `mcpServer.taskStoreUrl` — the chart does not auto-derive it from `taskStore.*` so
  both in-cluster and external task-stores are supported.
- **Auth tokens via a Kubernetes Secret.** Both the inbound bearer token MCP server requires
  (`SHIPWRIGHT_MCP_SERVER_TOKEN`, secures the tool surface itself) and the outbound
  task-store bearer token (`SHIPWRIGHT_TASK_STORE_TOKEN`, authenticates the mcp-server to
  the task-store) are always sourced via `secretKeyRef`, never plaintext env. Add them to
  a Secret (default: `shipwright-secrets`), then reference via
  `mcpServer.auth.existingSecret`:

```bash
kubectl -n shipwright patch secret shipwright-secrets --type merge \
  -p "{\"stringData\":{\"SHIPWRIGHT_MCP_SERVER_TOKEN\":\"$(openssl rand -hex 32)\",\"SHIPWRIGHT_TASK_STORE_TOKEN\":\"<token>\"}}"
```

The MCP server runs as a standalone `Deployment` (one pod by default) listening on
port **3010**. By default the Service is `ClusterIP`-only and has no external route —
reachable only from within the cluster. **Deliberately exposing it externally
(e.g. via `networking.type=ingress` or `networking.type=gateway`) is a separate, human
decision outside this chart.** The chart only renders the internal ClusterIP Service; any
external path routing is operator-driven.

To let Claude connect as a custom connector, set `mcpServer.oauth.enabled=true` and
`mcpServer.publicUrl`, then opt in to exposure with `mcpServer.expose.enabled=true`. With
`networking.type=gateway` the chart renders one HTTPRoute (no prefix stripping) for these
four paths, and admits the gateway namespace in the server's NetworkPolicy. An edge you
manage yourself must forward the same paths **unauthenticated** (the server does its own
bearer and OAuth checks): `/mcp`, `/mcp/oauth/*`, `/.well-known/oauth-authorization-server`
and `/.well-known/oauth-protected-resource`. `/health` need not be exposed. How to add the
connector and the questions it answers: [mcp-tools.md](./mcp-tools.md).

See [configuration-agent.md](./configuration-agent.md#metrics--admin--chat--task-store-services)
for the full list of MCP server env vars and their defaults.

#### MCP chat tools (opt-in)

With chat on, a person signed in through the connector can list the agents they may
chat with, send them messages and read the replies. Some of these tools write; see the
chat tools in [mcp-tools.md](./mcp-tools.md). Chat is **off** by default
(`mcpServer.chat.enabled=false`).

Create the chat key and register it with the admin under the `chat` scope. The
commands below replace `SHIPWRIGHT_ADMIN_API_KEYS`: if it already has entries, keep
them and add the new one after a comma.

```bash
CHAT_KEY=$(openssl rand -hex 32)
kubectl -n shipwright patch secret shipwright-secrets --type merge \
  -p "{\"stringData\":{\"SHIPWRIGHT_MCP_SERVER_CHAT_KEY\":\"$CHAT_KEY\",\"SHIPWRIGHT_ADMIN_API_KEYS\":\"mcp-chat:$CHAT_KEY:chat\"}}"
```

```yaml
chat:
  enabled: true
admin:
  extraEnv:
    - name: SHIPWRIGHT_ADMIN_API_KEYS
      valueFrom:
        secretKeyRef:
          name: shipwright-secrets
          key: SHIPWRIGHT_ADMIN_API_KEYS
mcpServer:
  chat:
    enabled: true
    adminUrl: http://shipwright-admin:3001 # http://<release fullname>-admin:<admin.service.port>
    # chatKey:            # defaults shown
    #   existingSecret: "" # empty = mcpServer.auth.existingSecret
    #   key: SHIPWRIGHT_MCP_SERVER_CHAT_KEY
    # maxWaitSeconds: 45
    # maxFileBytes: 1048576
```

The render fails, naming the setting, unless `admin.enabled`, `chat.enabled`, an
`admin.extraEnv` entry named `SHIPWRIGHT_ADMIN_API_KEYS` and
`mcpServer.chat.adminUrl` are all set. The chart checks that the entry exists, not
what the Secret holds. The key is always a Secret reference; it can act as any
person on the chat API, so treat it as a high-value secret. Restart the admin and
MCP server pods after changing it.

With `networkPolicy.services.enabled`, the admin policy also admits the MCP server
pods on the admin port. Chat tools need OAuth sign-in (`mcpServer.oauth.enabled`):
the static service token is always refused.

By default only platform admins can sign in. To let account owners and members
connect, limited to the chat tools, set `mcpServer.memberSignIn=true` (the render
then also requires `mcpServer.metricsUrl`). They are shown and can call only the
chat tools; the read tools are hidden and refused. Their token refresh re-checks
the account membership at the metrics service and is refused when it is gone or
the check is unavailable. Setting it back to `false` cuts their connections off at
once. See `SHIPWRIGHT_MCP_SERVER_MEMBER_SIGN_IN` in
[configuration-agent.md](./configuration-agent.md#metrics--admin--chat--task-store-services).

### Tenant agent NetworkPolicy (self-serve, opt-in)

Tenant agents (agents with an account while `selfServe.enabled=true`, the setting that opens signup and applies the pod restrictions) run user-controlled workloads in the shared agent
namespace (`agent.provisioning.namespace`, else the release namespace), so they
must not be able to reach other pods, the node, the cloud metadata service, or
the in-cluster API server. Set `selfServe.networkPolicy.enabled=true` to render
`templates/tenant-networkpolicy.yaml` (default `false` renders nothing).
**Do not enable tenant agents without this policy.**

The policy selects pods labelled `shipwright.dev/tenant=true` and allows:

| Direction | Allowed | Details |
|-----------|---------|---------|
| Egress | DNS | `kube-dns` pods (`k8s-app=kube-dns`) in `kube-system`, port 53 UDP and TCP |
| Egress | Node-local DNS | each CIDR in `selfServe.networkPolicy.dnsCidrs` (default `169.254.20.10/32`, the GKE NodeLocal DNSCache), port 53 UDP and TCP |
| Egress | Shipwright services | admin, task-store and chat pods in the release namespace (selected by the chart's `app.kubernetes.io/{name,instance,component}` labels) |
| Egress | Public internet | `0.0.0.0/0` with `ipBlock.except`: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` |
| Ingress | Admin only | admin pods in the release namespace; everything else is denied |

The `except` list is what blocks other pods, nodes, the metadata endpoint
(`169.254.169.254`) and the in-cluster API server (a private ClusterIP).
Traffic to the Shipwright services above is allowed by the explicit pod
selectors, not by the `ipBlock`.

**Cluster resolver.** Clusters using a node-local DNS cache (GKE NodeLocal
DNSCache, Dataplane V2) point pods at a link-local address that the
`169.254.0.0/16` exclusion would otherwise drop, so every lookup fails. The
default `dnsCidrs` covers GKE's `169.254.20.10`. On other clusters, find the
resolver with `cat /etc/resolv.conf` in any pod (the `nameserver` line) and set
`selfServe.networkPolicy.dnsCidrs` to its `/32`, e.g.
`--set 'selfServe.networkPolicy.dnsCidrs={10.96.0.10/32}'`.

> **CNI requirement:** a NetworkPolicy is only enforced if the cluster's CNI
> implements it. Without enforcement the resource is accepted and silently does
> nothing. The default `kindnet` (kind) does **not**
> enforce NetworkPolicy; GKE needs
> network policy enforcement (or Dataplane V2) enabled on the cluster; EKS needs
> the VPC CNI network policy feature or Calico/Cilium. Verify enforcement
> before enabling tenants.

## Network and pod-security hardening

The chart ships opt-in building blocks. Wider cluster policy is yours to add.

### Network policies

- **Tenant policy: enable it first.** `selfServe.networkPolicy.enabled=true`
  renders the tenant agent policy described
  [above](#tenant-agent-networkpolicy-self-serve-opt-in). Turn it on before
  allowing any tenant agents.
- **Service ingress policy: available.** `networkPolicy.services.enabled=true`
  renders an ingress-only NetworkPolicy per enabled service (admin, chat,
  whisper, task-store, metrics, mcp-server; `templates/service-networkpolicy.yaml`).
  It has no egress rules. Add callers that sit outside the release (a managed
  gateway's source CIDR, an extension caller) with
  `networkPolicy.services.extraIngress`. Default `false` renders nothing.
  The admin policy also admits the in-release callers of admin: metrics pods
  (when `metrics.enabled` and `metrics.provider.adminUrl` is set), mcp-server
  pods (when `mcpServer.enabled` and `mcpServer.chat.enabled`) and the
  `helm test` pod. The `helm test` pod
  is also admitted to the chat, task-store and metrics policies, because
  `test-connection` probes those services directly; it is not admitted to
  whisper or mcp-server. No other policy gains these peers. With `networking.type: ClusterIP` behind an externally
  managed gateway, list the gateway namespace in `extraIngress`; otherwise the
  metrics policy renders deny-all.
- **Default-deny and egress restriction: yours to add.** The chart does not
  render a namespace-wide default-deny policy or egress rules for the platform
  services. Write them for your CNI (DNS, database, identity provider and
  upstream APIs differ per cluster).
- Every NetworkPolicy needs a CNI that enforces it; see the CNI requirement
  above.

### Pod Security Admission

Running the namespace under Pod Security Admission `restricted` is an operator
goal, not something the chart enforces. The task-store, metrics and mcp-server
Deployments set these fixed values (no `values.yaml` keys):

| Level | Setting |
|-------|---------|
| Pod | `runAsNonRoot: true` |
| Pod | `seccompProfile.type: RuntimeDefault` |
| Every container, including init containers and the `cloud-sql-proxy` sidecar | `runAsNonRoot: true` |
| Every container | `allowPrivilegeEscalation: false` |
| Every container | `capabilities.drop: [ALL]` |
| `wait-for-postgres` init container (task-store, metrics) | `runAsUser: 65534` (busybox defaults to root) |
| `wait-for-postgres` init container (task-store, metrics) | `readOnlyRootFilesystem: true` |

`readOnlyRootFilesystem` is set only on the init containers above; the main
containers do not set it.

**Known gaps** (not yet restricted, so the namespace will not pass `restricted`
until you handle them):

- The admin, chat and whisper Deployments set no `securityContext`.
- The bundled PostgreSQL subchart (and other bundled subcharts) use their own
  security settings; configure them through that subchart's values.
- The chart's Jobs (database bootstrap, cert-manager bootstrap) set no
  `securityContext`.
