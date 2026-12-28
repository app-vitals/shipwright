# Plan: node-26-15-1-bump

Remediate CVE-2026-143945 (V8 `JSON.parse()` use-after-free, Node 26.0.0 up to but not including 26.15.1). Our pinned `node:26-trixie-slim` digest is Node 26.15.0, so every image that copies the node binary from it is affected. Services run on Bun, so exposure is limited to node as a tool runtime (CLI tools, prisma), not the app code.

## Design

Business logic, views, APIs and DB: no change. Only pinned image digests move from `sha256:d1bc497dd8ce…` (26.15.0) to `sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e` (26.15.1, the current upstream `26-trixie-slim` index digest).

Consumers of the digest (enumerated by grep over all repos on main; these are the only three):

| Pin | file | role |
|---|---|---|
| shipwright | `mirror/images.json:6` | mirror source of truth; `mirror-images.yml` syncs it to `ghcr.io/app-vitals/mirror/library/node` on push to main |
| agent | `runtime/Dockerfile:30` | `node-source` stage; base of the shipwright agent and specialists images (they derive FROM the agent runtime) |
| vitals-os | `Dockerfile:9` | `node-source` stage of the production image |

Order matters: the Dockerfile pins reference the GHCR mirror, so the mirror must publish the new digest first. Tasks 2.1 and 2.2 depend on 1.1.

Breaking change scan: none. A digest bump within the same `26-trixie-slim` tag is not an interface change. Safe to deploy standalone: yes, for each task.

The agent image's rollout to the shipwright agent and specialists images goes through the existing agent image release chain; no task is added for it.

## Tasks

| Task | Repo | Depends on | Model |
|---|---|---|---|
| node-26-15-1-bump-1.1 | app-vitals/shipwright | — | haiku |
| node-26-15-1-bump-2.1 | app-vitals/agent | 1.1 | haiku |
| node-26-15-1-bump-2.2 | app-vitals/vitals-os | 1.1 | haiku |

```
[START]
  └─ node-26-15-1-bump-1.1: mirror digest bump (shipwright)
        ├─ node-26-15-1-bump-2.1: agent runtime Dockerfile
        └─ node-26-15-1-bump-2.2: vitals-os Dockerfile
```

## Notes

- Dependency edges are plain (merged), not `@released`/`@deployed`: tasks in the shipwright repo merged since 2026-12-10 carry no `releasedAt`/`deployedAt`, so the gate could not be verified and was dropped per the planning rules.
- Mirror first-sync of a new image can fail with DENIED; a rerun of `mirror-images` fixes it.
- Out of scope: the other advisories handled elsewhere (glob/minimatch/effect bumps in vitals-os).
