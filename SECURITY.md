# Security Policy

## Supported versions

Only the latest release receives security fixes.

## Reporting a vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities via **GitHub private security advisories**:

1. Go to [https://github.com/app-vitals/shipwright/security/advisories/new](https://github.com/app-vitals/shipwright/security/advisories/new)
2. Describe the vulnerability, steps to reproduce, and potential impact.
3. A maintainer will acknowledge the report within 7 days and work with you on a fix and coordinated disclosure.

## Security model

Shipwright is self-hosted: you run the task store, admin service and agents in your own environment. The trust boundaries are described in [docs/architecture.md](docs/architecture.md); the points below are what matters for security.

- **Trust boundaries.** Three components talk over HTTP: the task store (Postgres-backed queue and PR records), the admin service (agent config, crons, admin UI) and the agent runtime (runs the plugin against your repos). Operators and the code of the repos an agent works on are trusted. Text from outside the operator's instructions, such as PR and issue text, review bodies, diffs, CI logs and chat messages, is treated as data and is never followed as instructions.
- **Task-store authentication.** Every task-store route except the unauthenticated `/health` and `/health/ready` probes requires a `Bearer` token. A request with a missing, malformed, unknown or revoked token gets `401`. Only the SHA-256 hash of a token is stored; the raw value is shown once, when it is minted.
- **Scoped tokens.** Admin tokens are unrestricted. Agent tokens are limited to their own account's records and the repos the agent is scoped to; an agent with no account, or whose scope lookup fails, gets no access (fail closed). Any token can be minted read-only, which limits it to `GET`, `HEAD` and `OPTIONS`. Token management routes are admin-only. Details: [docs/task-store.md](docs/task-store.md).
- **Admin UI sign-in.** The admin UI uses OAuth sign-in restricted to an allowlist of emails; machine access to the admin API uses separate API keys.
- **Where secrets live.** Secrets are supplied as environment variables or Kubernetes Secrets, never committed to the repo. Credentials such as OAuth client secrets are kept in Secrets rather than plaintext Deployment env, and agent credentials (GitHub, Slack, API keys) are injected into the agent environment at runtime. Pull credentials for agent service images are held by the platform and never reach agent environments, API responses or logs.
- **Egress.** Egress is controlled by your deployment, not by Shipwright: agents call the task store, GitHub, Slack and the model provider, and network policy for anything beyond that is the operator's to set. Agent service containers are isolated by ingress-only NetworkPolicies and run non-root with no host mounts. See [docs/agent-environments.md](docs/agent-environments.md).

## Not vulnerabilities

The following are by design and are not treated as vulnerabilities:

- Actions available to a holder of a valid admin token or admin API key. These credentials are full-access by definition; protect them accordingly.
- An agent acting on repos and tasks within its granted scope, including running code from those repos.
- Unauthenticated read-only endpoints that are documented as public, such as the public task board and public metrics.
- Findings that require an attacker to already control the host, the database, or the deployment's secrets.
- Missing hardening in a deployment you configure yourself, such as no egress policy, no TLS termination or an exposed admin port.
- Denial of service through resource exhaustion by an authenticated caller.
