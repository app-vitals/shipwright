# Reconcile hook hardening

Follow-up to the opt-in post-upgrade agent reconcile hook (#6175).

## Requirements
- The hook must not reconcile against the old admin pod during a rolling update.
- A failed reconcile must be able to be kept from failing the upgrade.

## Success Criteria
- Admin Deployment has a readiness probe so Helm `--wait` and Argo CD health mean "serving".
- `agent.provisioning.reconcileOnUpgrade.failurePolicy` (`fail` default | `ignore`) controls whether hook failures fail the release.
- Docs state that Helm installs need `--wait` for the hook to be race-free.
