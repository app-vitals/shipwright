# Plan: chart-reconcile-on-upgrade

## Pass 1 — 2026-12-09 — no spec (verbal request)

### Request
Helm-only installs have no step that rolls existing agent Deployments onto a new image after an upgrade. Today docs tell operators to call `POST /agents/reconcile` by hand. Add an opt-in chart hook that does it.

### Design
- The original idea (an image-only startup reconcile flag in the platform repo) was dropped: the full reconcile also corrects env, resources, probes and labels, and the production overlay already runs the full reconcile as a post-sync Job. Self-hosters should get the same behavior.
- One new chart value `agent.provisioning.reconcileOnUpgrade` (default disabled) renders a hook Job in the shipwright chart:
  - Helm hooks `post-install,post-upgrade` plus Argo CD `PostSync` annotations; hook-delete-policy before-hook-creation,hook-succeeded.
  - Waits for admin `/health`, then calls `POST /agents/reconcile` with a bearer from a user-supplied Secret reference.
  - Fails on 401/403, other non-2xx, or a non-empty `failed[]`.
- Identity moves: in `perAgent` identity mode the full reconcile also moves existing owned agents onto their own identity (feature added 2026-10-20; only that mode). The chart refuses to render the hook in `perAgent` mode unless `allowIdentityMoves=true`. Shared mode (default, and the only known install) moves nothing.
- Scaled-down agents: reconcile patches the Deployment template only and never sets replicas, so no pods start. Unverified; the task notes it.
- No platform-repo change, so the breaking-change gate is not involved.

### Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| chart-reconcile-on-upgrade-1.1 | none | none | |

Safe to deploy standalone: yes (additive, default off).

### Decision Log
- Hook vs startup flag: chose chart hook — reuses the full reconcile already trusted in production.
- perAgent: guarded rather than adding a `moveIdentities` param to the platform API.
