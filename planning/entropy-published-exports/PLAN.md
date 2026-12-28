# Plan: entropy-published-exports

## Pass 1

### Problem

The entropy rules for unused exports and unreferenced files know nothing about
published packages. They flag symbols that outside users may import, and can miss that
tests use a symbol.

### Design

- Exported surface has external and internal users. Keep both as small as possible.
- Removing something from a published package's surface is a breaking change, like an
  API break. It is never an automatic fix.
- Unused exports that are not published: fix as today.
- Published ones with no use in the repo: list them in the entropy report as published
  surface, with no task.
- A package is published when it is not private and has `publishConfig` or `files` in
  `package.json`. "Not private" alone is wrong: unpublished services often omit it.
- A script decides which symbols and files are reachable from a published package's
  entry points (`exports`, `main`, `bin`, following re-exports), not model judgment.
- Imports from test files count as use.

### Tasks

| Task | Depends on | HITL |
|---|---|---|
| entropy-published-exports-1.1 | - | |

The existing cleanup task `entropy-dead_exports-agent-2026-W49` now depends on 1.1
being deployed.

### Breaking Change Safety

Safe to deploy standalone: yes. It only narrows what the entropy skills act on.
