# Plan: bun-1-5-upgrade

Home repo: `app-vitals/shipwright` · Also targets: `app-vitals/agent`, and `app-vitals/vitals-os` · Spec: `PRODUCT-SPEC.md` (spec 1)

## Pass 1 — 2026-12-23 — specs 1

### Design

**Approach.** One coordinated bump, in dependency order: the mirror (already carries `oven/bun:1.5.0-slim`, landed in #6848; the only source for the images the Dockerfiles pull), then each repo's Dockerfiles and CI pins together, then the release conductor adopts the new agent release downstream.

**Inventory (bun 1.4.5 today).** Shipwright: the `admin`, `agent`, `local`, `mcp-server`, `metrics` and `task-store` Dockerfiles (each pins mirrored `oven/bun:1.4.5-slim@sha256:b780593…`), pinned `bun-version: "1.4.5"` in several `ci.yml`, `local-image.yml` and `bump-agent.yml` steps, a floating `bun-version: "1.x"` in other `ci.yml` jobs, `deploy-site.yml`, `helm.yml`, `preview.yml` and the `preview-env` action, and `setup-bun` steps with no `bun-version` at all (so they float) in `mirror-images.yml` and `platform-docs-guard.yml`. Agent: `admin`, `chat` and `runtime` Dockerfiles, about 15 workflow pins across `ci.yml`, `release.yml` and `consumer-smoke.yml`, and `release-workflow.unit.test.ts`, which asserts `1.4.5`. The mirror manifest on main already holds `1.5.0-slim` (#6848, digest `sha256:87bb0c9…`) alongside `1.4.5-slim`, `1.4.0` and `1-slim`. Vitals-os pins 1.4.5 in a Dockerfile and in workflows.

**Release-note risks to check on each repo's suites** (from the Bun 1.5 post; the full "Upgrading" list was not read): `bun test --coverage` no longer counts skipped branches, so coverage minimums may drop; async assertions need an `await`; `bun <name>` keeps running a script of that name; `Bun.serve()` and `bun build` default to production; `--isolate=modules` undoes `process.env` and `globalThis` changes between files. The runtime image's node-source stage comment says its Debian release matches `oven/bun:1.4.5-slim`; confirm 1.5.0-slim is still trixie.

**Ordering and verification.** The mirror entry already landed (#6848); each dependent task verifies the digest exists in the mirror by registry check before relying on it. No bun version is left floating.

### Tasks

| ID | Repo | Title | Deps | Model |
|---|---|---|---|---|
| bun-1-5-upgrade-1.2 | app-vitals/shipwright | build: move all six shipwright Dockerfiles and every CI setup-bun step (incl. unversioned ones) to bun 1.5.0 | — | sonnet |
| bun-1-5-upgrade-2.1 | app-vitals/agent | build: move agent images and CI to bun 1.5.0 | — | sonnet |
| bun-1-5-upgrade-3.1 | app-vitals/vitals-os | build: move images and CI to bun 1.5.0 | — | haiku |

### Dependency Map

```
[START]  (mirror 1.5.0-slim already on main, #6848)
  ├─ bun-1-5-upgrade-1.2 (shipwright)
  ├─ bun-1-5-upgrade-2.1 (agent)  -> adopted by the release conductor, no task
  └─ bun-1-5-upgrade-3.1 (vitals-os)
```

### Breaking Change Safety

- 2.1 changes `runtime/Dockerfile` (a contract path) from one bun tag to another, so consumers must not move before its release exists. Adoption is conductor-owned (CLAUDE.md, "Platform bumps are conductor-owned"): `bump-agent.yml` delivers the new agent release on `chore/platform-release`, so no consumer adoption task is filed.
- The mirror's 1.5.0-slim entry (#6848) was additive; the 1.4.5 entry stays, so nothing pinned to it breaks.
- The three tasks are independent of one another and each is safe to deploy standalone, provided the 1.5.0-slim digest is confirmed in the mirror by registry check first.

### Decision Log

- Home repo is shipwright because the mirror manifest lives there.
- The 1.5.0 release notes were only partly read; each repo task records behaviour deltas found when running its suites.
- vitals-os's open Renovate PR for the CI-only bump is superseded by 3.1.
- Former 2.2 (shipwright) and 2.3 (downstream consumer) were dropped: each changed only the agent pin or `docs/platform/` snapshot, which CLAUDE.md forbids as a pure-bump consumer task because the conductor already does it.
- 1.2 now covers all six Dockerfiles and the unversioned `setup-bun` steps, so no bun version is left floating in this repo.
- Former 1.1 (mirror `oven/bun:1.5.0-slim`) was dropped because #6848 already landed it on main; 1.2, 2.1 and 3.1 keep their IDs and have no deps.
