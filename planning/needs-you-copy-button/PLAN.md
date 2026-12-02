# Plan: needs-you-copy-button

## Pass 1 — 2026-12-02 — spec none (verbal request)

**Request:** add a copy button in the Command column of the session detail "Needs you" panel (tasks waiting on a human).

### Design
- **Views/UX:** `renderNeedsYouPanel` in `admin/src/coding/admin-ui-work-item-pages.ts` renders the command hint (`waitingTaskHint`) as plain text in a `<code>`. Add a Copy button beside it carrying the command in a `data-copy` attribute.
- **Client JS:** one delegated click handler in the session page's existing `<script>`: `navigator.clipboard.writeText`, fallback to a hidden textarea + `execCommand('copy')`; label flips to "Copied" for ~1.5s.
- **API/DB/business logic:** none.
- **Safe to deploy standalone:** yes (purely additive).
- **Assumption:** "sessions page" = session detail Needs-you panel (confirmed by Dan).

### Tasks
| Task | Title | Deps | Layer | Hours | Complexity | Model |
|---|---|---|---|---|---|---|
| needs-you-copy-button-1.1 | feat: add copy button to Needs-you command column | — | Frontend | 1 | 2 | haiku |

### Dependency Map
```
[START]
  └─ needs-you-copy-button-1.1 (no deps)
```
