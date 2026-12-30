# Plan: sessions-mobile-columns

## Goal
The sessions list (`/admin/sessions`) shows its most important columns first, so they are easy to read on a phone.

## Design
Only `admin/src/coding/admin-ui-sessions-list.ts` changes markup (`sessionRow` and `renderSection`). No API, data or DB change.

| Section | Column order |
|---|---|
| Waiting on you | Session, Open/Total, Status, Account (admin only), Owner, Agents, Repos, Waiting since, Last activity |
| Active, Closed | Session, Open/Total, Account (admin only), Owner, Agents, Repos, Waiting since, Last activity |

Header cells and body cells move together. Help tips stay on their headers. Column count is unchanged.

## Tasks
| Task | Depends on | Blocks | HITL |
|---|---|---|---|
| sessions-mobile-columns-1.1 | - | - | |

Dependency map: `[START] -> sessions-mobile-columns-1.1`

## Breaking change safety
Safe to deploy standalone: yes (presentation only).
