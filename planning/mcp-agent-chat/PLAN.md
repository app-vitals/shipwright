# Plan: mcp-agent-chat

Spec: `planning/mcp-agent-chat/PRODUCT-SPEC.md` (spec 1). Repos: app-vitals/shipwright (home), app-vitals/agent.

## Pass 1 — 2026-12-23 — specs 1

### Technical design

**Approach.** Reuse the existing chat service, poll loop and console page; fix the gaps the spec lists, add one admin chat API that acts for a named person from shared access rules, and add a separate write-capable tool path in the MCP server that holds no rules. All platform changes are additive.

- **Chat service (`agent/chat`)**: nullable columns (`lastActivityAt`, author/origin/`inReplyToMessageId`, thread `createdByEmail`/`origin`, `archivedAt`), a new idempotency table, a `claim-next` route, optional list parameters, derived titles, a retention sweep that waits for the boot backfill.
- **Runtime (`agent/runtime`)**: poll loop uses claim-next with a concurrency cap (default 3) and 404 fallback to the per-thread path, sends progress phase, prefixes sender, attaches reply files.
- **Admin (`agent/admin`)**: one shared chat-access module used by the console and the new chat-only-scope API; role decided from admin data per request; one message state model; audit and rate limit; console page paging/search/newest-first.
- **MCP server (`shipwright/mcp-server`)**: chat tool type, registry list and context separate from read tools; chat client with an allow-list; bounded wait by short polls; chat grant on tokens; optional chat-only sign-in for owners/members behind a default-off setting.

**Spec-mandated order**: chat service -> admin API/console -> runtime -> platform release (conductor-owned, no task) -> MCP tools -> chart/docs -> member sign-in.

**Per-feature test layers** adopted from the spec's Testing Strategy (F1,2,3,4,6,11,12 integration; F5 smoke + unit matrix; F7 e2e; F8,10 smoke; F9,13 unit/static).

### Tasks

| Task | Repo | Title | Depends on | HITL | Cx/Model |
|---|---|---|---|---|---|
| 1.1 | agent | feat: chat lastActivityAt, activity ordering, search and cursor paging | — |  | 4/sonnet |
| 1.2 | agent | fix: claim next queued chat message across threads with concurrent pickup | 1.1 |  | 5/opus |
| 1.3 | agent | feat: record message author, origin and reply link, and prefix the sender in chat prompts | 1.1, 1.2 |  | 5/opus |
| 1.4 | agent | feat: idempotent sends, atomic start-thread-and-send and message size cap in chat service | 1.3 |  | 4/sonnet |
| 1.5 | agent | feat: derive and require thread titles | 1.1, 1.4 |  | 3/sonnet |
| 2.1 | agent | refactor: move chat access rules into one shared module and close two gaps | — |  | 4/sonnet |
| 2.2 | agent | feat: chat-only key scope and admin chat API acting for a named person | 2.1, 1.1, 1.2, 1.3, 1.4, 1.5 |  | 5/opus |
| 2.3 | agent | feat: console chat page paging, server search, newest-first messages and per-message status | 2.1, 1.1, 1.3 |  | 5/opus |
| 3.1 | agent | feat: attach workspace files named in chat replies | 1.2, 1.3 |  | 4/sonnet |
| 3.2 | agent | feat: archive and optional purge of idle chat threads, off by default, with an archived option on the admin chat API thread list | 1.1, 1.2, 1.4, 1.5, 2.2, 2.3 |  | 5/opus |
| 3.3 | agent | feat: platform chart settings for chat retention, poll concurrency and chat key wiring | 1.2, 2.2, 3.2 |  | 3/sonnet |
| 4.1 | shipwright | feat: separate write path for chat tools in the MCP server | 2.2@released |  | 5/opus |
| 4.2 | shipwright | feat: MCP chat tools for listing (including archived threads), reading, sending, waiting, cancelling and renaming | 4.1, 2.2@released, 3.2@released |  | 5/opus |
| 4.3 | shipwright | feat: chat grant on MCP sign-in limited to approved clients | 4.2 |  | 5/opus |
| 4.4 | shipwright | feat: chart values, network policy, docs and contract test for MCP chat | 4.2, 4.3, 2.2@released, 3.3@released |  | 4/sonnet |
| 4.5 | shipwright | feat: send one inline file with chat_send | 4.2, 3.1@released |  | 3/sonnet |
| 4.6 | shipwright | feat: optional chat-only sign-in for account owners and members | 4.3, 4.4 |  | 5/opus |
| 5.1 | shipwright | chore: provision chat key and enable MCP chat in the deployment | 4.4, 4.6 | ⚠ HITL | 1/haiku |

One PR per feature per repo (no bundles). Features split across repos or parts: F5 -> 2.1 + 2.2, F10 -> 4.3 + 4.6, F12 -> 3.1 + 4.5, F13 -> 3.3 + 4.4, F11 -> 3.2 (service, console, admin API archived option) + 4.2 (`chat_threads_list` archived option), F4 chat half 1.4 (rate limit lives in 2.2), F6 title rule for API starts lives in 2.2. Dependencies carrying `@released` are verified: 216 of 500 recent `app-vitals/agent` tasks have a non-null `releasedAt`. Same-file work (message-service, chat-poller, admin-ui) is serialised by dependency edges to avoid conflicts and migration-number collisions (message-service: 1.1 -> 1.2 -> 1.3 -> 1.4 -> 1.5; chat migrations: 1.1 -> 1.3 -> 1.4 -> 1.5 -> 3.2; check `ls chat/prisma/migrations` before numbering).

### Dependency map

```
[START]
 ├─ 1.1 activity lists ──┬─ 1.3 authorship (also needs 1.2) ── 1.4 safe sends
 ├─ 1.2 claim-next (needs 1.1) ─┘
 ├─ 1.5 titles (needs 1.1, 1.4)
 └─ 2.1 access module ── 2.2 admin chat API (needs 1.1-1.5) ──┐
                         2.3 console page (needs 2.1,1.1,1.3)  │
 3.1 reply files (1.2,1.3)   3.2 retention + archived list option (1.1,1.2,1.4,1.5,2.2,2.3) │
 3.3 platform chart (1.2,2.2,3.2)                              │
 [platform release, conductor-owned]                           │
 4.1 write path (2.2@released) ── 4.2 chat tools (4.1, 2.2@released, 3.2@released)
      4.3 chat grant (4.2) ── 4.4 chart/docs/contract (4.2,4.3,2.2@released,3.3@released)
      4.5 inline file (4.2, 3.1@released)   4.6 member sign-in (4.3,4.4) ── 5.1 HITL (4.4,4.6)
```

### Breaking-change safety

- All chat/admin changes are additive (nullable columns, optional parameters, new routes, new table). The idempotency uniqueness lives in a new table because a unique index on `Message` is classified breaking.
- The one open risk is widening the exported `AdminScopeKind` union for the chat scope (F5). Decision: task 2.2 runs `bun run check:breaking-change` first; if breaking, `feat!:` plus a paired `@released` consumer task (branch from the configured lookup, not invented).
- Platform pins and `docs/platform/` are conductor-owned: no task here bumps them. 4.4 blocks until the platform release carrying the chat API is pinned.
- Safe to deploy standalone: yes for every task; the chat tools are absent unless chat is configured, and the chat grant is absent from old tokens.

### Human steps

Task 5.1 holds the only human-only work (chat key secret, connector reconnect, retention periods, member sign-in switch).

### Not carried

- "all gates in both repositories pass" and "`task ci` passes" are enforced by each repo's merge gate, not by a task.
- The short deployment spec for the private deployment repository is out of this repo; noted in 5.1.

## Decision Log

- Bundling: user chose one PR per feature, not bundling F3+F4 (2026-12-23).
- Scope-type widening: gate check performed inside task 2.2, no speculative consumer task (2026-12-23).
