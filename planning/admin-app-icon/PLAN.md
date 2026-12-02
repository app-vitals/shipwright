# Plan: admin-app-icon

Add the Shipwright icon (as published on the Shipwright site) to the Shipwright admin app: browser favicon, home-screen/PWA icons and a header logo.

## Pass 1 — 2026-12-02

### Design
The admin UI shell is rendered by `@app-vitals/agent-admin` (built from `app-vitals/agent`), which Shipwright consumes.

- **PWA / home-screen icons:** `pwaAssetsDir` is already injectable via the extension's `ui` deps (`AdminUIDeps`). Shipwright points it at its own `icons/` directory; no change in `agent` needed.
- **Gap:** the layout emits no `<link rel="icon">` and no header logo. One small, generic change in `agent` adds a favicon link (always, pointing at the existing `/admin/icons/favicon-32.png` route) and an optional header logo that renders only when configured.
- **Shipwright side:** generate the six PWA PNGs from `site/public/shipwright-icon.svg`, set `pwaAssetsDir`, enable the logo.

Files: `agent/admin/src/admin-ui-layout.ts`, `agent/admin/src/admin-ui.ts` (deps), `shipwright/admin/src/coding/coding-admin-extension.ts`, new `shipwright/admin/pwa-assets/icons/*.png`.

### Tasks
| Task | Repo | Depends on | HITL |
|---|---|---|---|
| admin-app-icon-1.1 | app-vitals/agent | — | |
| admin-app-icon-2.1 | app-vitals/shipwright | admin-app-icon-1.1@deployed | |

### Dependency Map
```
[START]
  └─ admin-app-icon-1.1: agent-admin favicon link + optional header logo
        └─ admin-app-icon-2.1: shipwright icon assets + wiring (needs 1.1 deployed, i.e. a released agent-admin)
```

### Breaking Change Safety
Both tasks are additive (new optional dep, new link tag). Safe to deploy standalone: yes.
`@deployed` verified: 179 tasks in `app-vitals/agent` have reached `deployed`.

### Decision Log
- Option 1 (configurable branding in agent-admin) chosen over swapping default icons, per Dan.
