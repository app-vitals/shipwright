# Plan: chart-reconcile-on-upgrade

## Pass 1 — 2026-12-09 — no spec (verbal request)

### Request
Helm-only installs have no step that rolls existing agent Deployments onto a new image after an upgrade. Today docs tell operators to call `POST /agents/reconcile` by hand. Add an opt-in chart hook that does it.

### Design
- The original idea (an image-only startup reconcile flag in the platform repo) was dropped: the full reconcile also corrects env, resources, probes and labels, and a deployment overlay already runs the full reconcile as a post-sync Job outside this repo (the manual flow is in `docs/deploy-kubernetes-provisioning.md`). Self-hosters should get the same behavior.
- One new chart value `agent.provisioning.reconcileOnUpgrade` (default disabled) renders a hook Job in the shipwright chart:
  - Helm hooks `post-install,post-upgrade` plus Argo CD `PostSync` annotations; hook-delete-policy before-hook-creation,hook-succeeded.
  - Waits for admin `/health`, then calls `POST /agents/reconcile` with a bearer from a user-supplied Secret reference.
  - Fails on 401/403, other non-2xx, or a non-empty `failed[]`.
  - Failure semantics: a failed post-upgrade hook Job marks the Helm release failed even though the new image has already rolled out. That is intended: it surfaces a reconcile that did not complete, and the operator re-runs `helm upgrade` or `POST /agents/reconcile`. Set `backoffLimit: 2` (retry transient errors, then fail) and `restartPolicy: Never`. With Argo CD the PostSync failure shows as a failed sync instead.
  - Wiring: no dedicated ServiceAccount (the Job calls only the admin HTTP API, so it uses the namespace default SA with `automountServiceAccountToken: false`); CLAUDE.md Debugging warns that hook-rendered SAs are recreated on every upgrade. The bearer comes from `agent.provisioning.reconcileOnUpgrade.tokenSecret.name` / `.key` (key defaults to `token`). The admin URL is built from the admin Service DNS name + port, the same derivation as `agent.provisioning.apiUrl`, with an optional override value.
- Identity moves: in `perAgent` identity mode the full reconcile also moves existing owned agents onto their own identity (feature added 2026-10-20; only that mode). The chart refuses to render the hook in `perAgent` mode unless `allowIdentityMoves=true`. Shared mode (default, and the only known install) moves nothing.
- Scaled-down agents: reconcile is believed to patch the Deployment template only and never set replicas, so no pods start. Not verifiable here: the provisioner lives in the agent-platform dependency, not in this repo (no `replicas` handling in `admin/src`). Task 1.1 therefore has an explicit acceptance step: check the provisioner source and, on a cluster, confirm a scaled-to-zero agent stays at 0 after the hook runs; if it scales up, gate the hook behind that finding.
- No platform-repo change, so the breaking-change gate is not involved.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| chart-reconcile-on-upgrade-1.1 | none | none | |

Safe to deploy standalone: yes (additive, default off).

### Decision Log
- Hook vs startup flag: chose chart hook — reuses the full reconcile that an existing deployment already runs.
- perAgent: guarded rather than adding a `moveIdentities` param to the platform API.
