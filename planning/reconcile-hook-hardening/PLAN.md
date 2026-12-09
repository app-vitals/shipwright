# Plan: reconcile-hook-hardening

## Pass 1 — 2026-12-09 — specs 1

### Design
Wait-for-new-admin: rely on the platform. Argo CD PostSync runs only after the app is Healthy; Helm `--wait` blocks post-upgrade hooks until the rollout completes. Neither is meaningful without a readiness probe, which the admin Deployment lacks (admin `/health` is a bare `{status:"ok"}`, no version). Add a probe on `/health`, document `--wait`, keep the hook's `/health` poll as fallback. Rejected: `kubectl rollout status` in the Job (extra SA/Role/RoleBinding + kubectl image); version-compare on `/health` (API change, breaks on sha-tagged images). Known gap: Helm without `--wait` can still hit the old pod; documented.

Soft-fail: `failurePolicy: fail|ignore` (default `fail`); `ignore` logs loudly and exits 0.

### Tasks
| Task | Depends on | HITL |
|---|---|---|
| reconcile-hook-hardening-1.1 feat(chart): add admin readiness probe on /health | — | |
| reconcile-hook-hardening-1.2 feat(chart): add failurePolicy to reconcile hook | — | |

Both safe to deploy standalone: yes (additive, defaults preserve behavior).
