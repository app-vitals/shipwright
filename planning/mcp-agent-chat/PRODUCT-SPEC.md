<!-- shipwright: session=mcp-agent-chat repos=app-vitals/shipwright,app-vitals/agent spec=0001 -->
# Chat With Agents Through the MCP Server — Product Specification

**Date**: 2026-12-22
**Session**: mcp-agent-chat
**Repos**: app-vitals/shipwright, app-vitals/agent
**Status**: Draft

## Overview

A person who runs Shipwright agents should be able to talk to them through the Shipwright MCP
server, so an AI assistant acting for that person can send a message to an agent, get the
answer back, and carry a conversation on later, without Slack in the middle. Every such chat is
stored in the chat service the platform already has and shows on the console's existing chat
page next to the chats people type there. Who may chat with which agent follows the access
rules the console already applies. The chat software is reused; where it has gaps that would
make this unreliable, this spec fixes them.

## Problem Statement

Today the only way for an MCP client to reach an agent is to post in Slack as the person and
come back later to re-read the thread. That has four costs:

- The exchange lives in Slack, not in Shipwright. The console chat page shows none of it.
- The client cannot tell "queued" from "working" from "failed"; it sees a placeholder and has
  to poll a Slack thread.
- A fresh client session can find a conversation again only if it kept the Slack ids.
- The MCP server is read-only, so the person still has to chat with agents directly for
  anything that is not a lookup.

The chat service that would replace this was built a while ago and has not been improved
since. Reading the code (nothing was run) found defects that an MCP client would hit quickly:

1. An agent polls only its 50 most recently *renamed or created* threads. Posting a message
   does not move a thread up, so a message in any other thread is never picked up.
2. While an agent is writing one reply, it starts no new poll pass, so a new message in any
   thread waits for the slowest reply in progress.
3. The console loads only the first 50 messages of a thread and the first 50 threads of an
   agent; later ones do not show, and title search covers only those 50.
4. Messages record no author and no origin, threads record no creator, and a reply is not
   linked to the message it answers.
5. A retried send creates a second message and a second agent run.
6. Nothing ever archives or expires a chat. A thread lives until someone deletes it.
7. The agent receives the bare message text, without the sender label it gets on Slack
   messages, and the progress phase it could report is never sent.

## Users & Context

- **A person with agents** (platform admin, account owner or account member) who wants their AI
  assistant to do the talking: ask an agent a question, hand it a spec file, answer the
  numbered questions it asks back, check on work in progress, cancel a run. The stated goal is
  that this person never has to chat with an agent directly again.
- **The AI assistant client** (the first official client is the person's assistant connected
  through the hosted MCP connector). It works in short tool calls, starts each session without
  memory of the last one, acts under the person's sign-in, and treats what an agent writes as
  information, not instructions. It needs: ids it can keep, a way to find a conversation again
  without ids, a clear state for every message, a bounded wait, safe retries, and a link it can
  hand the person.
- **The same person in the console**, who wants to open the chat page, pick an agent and read
  everything that was said, whoever or whatever sent it.

Roles, as the code names them: **platform admin** (allow-listed email; every agent),
**account owner** (every agent of their own account, plus agents they are a member of) and
**account member** (only agents they hold a membership row for).

---

## Features

### Feature 1: Chat lists that follow real activity

**Priority**: High
**Description**: Threads carry a last-activity time that moves on every message, and both
thread and message lists can be ordered, searched and paged by the server. Everything later in
this spec depends on it.

**User Stories**:
- As a person in the console, I want the thread I just wrote in at the top of the list so that I can find active conversations.
- As an MCP client, I want to list an agent's threads by recent activity or by title so that a fresh session can find a conversation without its id.

**Requirements**:
- `Thread` gains a nullable `lastActivityAt`, set in the same transaction as every message create and every reply. Heartbeats never touch it. `updatedAt` keeps its current meaning.
- The migration only adds the column and copies `updatedAt` into it. A guarded, idempotent boot-time backfill then sets it to the newest message time for threads that have messages.
- Thread list gains optional parameters: `order=activity`, `q` (case-insensitive title substring, matched in the database), `activitySince`, a cursor for paging, and returns a next cursor. With no parameters the response is exactly what it is today.
- Message list gains optional `order=desc` and `before` / `after` message-id cursors. With no parameters the response is exactly what it is today.
- A new index supports listing by agent and activity.

**Acceptance Criteria**:
- [ ] Posting a message or a reply in a thread moves that thread to the top of `order=activity` for its agent; a heartbeat does not change `lastActivityAt` (integration test).
- [ ] With 120 threads for one agent, paging by cursor returns each thread exactly once, including when a thread's activity changes between pages (integration test).
- [ ] `q=deploy` returns a matching thread that is not among the agent's 50 newest (integration test).
- [ ] With 130 messages in a thread, `order=desc` returns the newest page first and `before` reaches the first message (integration test).
- [ ] Calls with none of the new parameters return the same body as before the change (smoke test), and the breaking-change gate classifies the API description and migration as non-breaking.

**Technical Considerations**: Reuse `ThreadService.list`, `MessageService.list` and `parseIntParam`. Prisma `contains` with `mode: "insensitive"` is enough; no search extension. Use a new column, not `updatedAt`, which also moves on rename. The gate treats any data update other than a plain column copy as breaking, which is why the true backfill runs at boot. `deleteThreadsForAgent` pages by offset and must stay correct. Chat handlers validate by hand so error text stays stable.

**Source Map**:
- `app-vitals/agent`: `chat/prisma/schema.prisma` — adds `lastActivityAt` and its index
- `app-vitals/agent`: `chat/src/thread-service.ts` — ordering, search, cursor
- `app-vitals/agent`: `chat/src/message-service.ts` — bumps activity in `create()` and `reply()`; newest-first paging
- `app-vitals/agent`: `chat/src/routes/threads.ts`, `chat/src/routes/messages.ts` — new optional parameters
- `app-vitals/agent`: `chat/src/openapi-schemas.ts`, `chat/openapi.json` — additive
- `app-vitals/agent`: `chat/src/main.ts` — boot-time backfill
- `app-vitals/agent`: `chat/src/test-support/test-fakes.ts`, `admin/src/http-chat-client.ts`, `docs/chat-service.md`

**Testing Strategy**: Layer: integration — ordering, paging and transactional bumps are Postgres behaviour; smoke covers the new query parameters.

---

### Feature 2: Agent pickup that misses nothing and does not queue behind one reply

**Priority**: High
**Description**: The agent asks the chat service for its next queued message across all of its threads, works several threads at once up to a cap, and reports what it is doing.

**User Stories**:
- As an MCP client, I want a message in any thread to be picked up promptly so that I am not waiting on an unrelated long reply.
- As a person watching the console, I want to see what phase a reply is in.

**Requirements**:
- New chat service call: claim the oldest queued user message for the calling agent across all its threads. It skips threads that already have a claimed, unanswered message (so one thread stays in order), skips archived threads, and returns the message with its thread id and thread kind.
- The poll loop uses that call and keeps claiming while replies are running, up to a configurable number of concurrent chat runs (default 3).
- When the chat service answers 404 for the new call (older chat image), the loop falls back to today's per-thread path.
- The loop sends the current progress phase with each heartbeat. The chat service already stores it and the console already reads it.
- Existing behaviour is kept: session key per thread, 3-second heartbeat, cancel observed on heartbeat, a reply is always posted, stalled messages are reaped.

**Acceptance Criteria**:
- [ ] A message posted in a thread that is not among the agent's 50 newest is claimed within two poll intervals (integration test).
- [ ] While a reply in thread A is still running, a message posted in thread B is claimed within two poll intervals (unit test with injected timers).
- [ ] Two queued messages in one thread are answered in the order they were sent, never at the same time (integration test).
- [ ] Two agent replicas calling claim-next at once never receive the same message (integration test).
- [ ] No more than the configured number of chat runs are in progress at once (unit test).
- [ ] Against a chat service without the new call, the loop still answers messages through the old path (unit test).
- [ ] A running reply's message shows a non-empty progress phase that changes as the run advances (integration test).

**Technical Considerations**: Reuse the conditional-update claim in `message-service.ts`, `processThread` unchanged, the per-session queue in the run supervisor, and the runner's progress callback (passed as `undefined` today). Row locking needs a raw query or a find-then-conditional-update with retry. Register the static route before `/threads/:id`. Keep the cap low by default: every run is a full agent process in one shared workspace. Agent and chat images roll out separately, hence the fallback.

**Source Map**:
- `app-vitals/agent`: `chat/src/message-service.ts`, `chat/src/routes/messages.ts`, `chat/src/app.ts` — claim-next
- `app-vitals/agent`: `chat/src/openapi-schemas.ts`, `chat/openapi.json`, `chat/src/test-support/test-fakes.ts`
- `app-vitals/agent`: `runtime/chat-poller.ts` — slot pool, fallback, phase on heartbeat
- `app-vitals/agent`: `runtime/http-chat-service-client.ts` — claim-next call, heartbeat body
- `app-vitals/agent`: `runtime/config.ts`, `runtime/boot.ts` — concurrency setting
- `app-vitals/agent`: `docs/chat-service.md`, `docs/configuration-agent.md`

**Testing Strategy**: Layer: integration — concurrent claims need real row locking; unit covers the slot pool and fallback with injected timers.

---

### Feature 3: Who wrote it, where it came from, and what it answers

**Priority**: High
**Description**: Every user message records its author and the surface it came through, every thread records who started it, and every reply records which message it answers. The console shows this, and the agent is told who is speaking, as it is on Slack.

**User Stories**:
- As a person in the console, I want to see which messages my assistant sent for me so that I can tell them from ones I typed.
- As an MCP client waiting for an answer, I want the reply to my message, not the reply to an earlier one.
- As an agent, I want to know who a chat message is from.

**Requirements**:
- `Message` gains nullable `authorEmail`, `authorName`, `origin` (`console` or `mcp`) and `inReplyToMessageId`. `Thread` gains nullable `createdByEmail` and `origin`. `Thread.memberId` is left as it is.
- Only an admin-token caller may set author, origin or creator. A request with an agent token that sets any of them is refused. This matters because an agent token may create messages in its own threads.
- `reply()` stores the id of the user message it answers.
- The console sets author and `origin: console` on what it sends, shows the author's name and a "via MCP" marker on message bubbles, and shows creator and last activity in the thread list. All of these are escaped.
- The chat prompt given to the agent carries the same sender prefix a Slack prompt carries, built from the stored author. The prefix helper moves to a small shared module. Messages with no stored author (older ones) are sent as today.
- A chat message that begins with a plugin command still runs that command with the prefix in front, on every supported runtime.
- Agent-to-agent ask threads keep their existing untrusted-text wrapping and get no person prefix.

**Acceptance Criteria**:
- [ ] A message sent through the admin chat API is stored with the acting person's email and `origin: mcp`; one sent from the console page is stored with `origin: console` (integration test).
- [ ] A request with an agent token that sets `authorEmail` or `origin` is refused and stores nothing (smoke test).
- [ ] With messages U1 and U2 queued in one thread, the reply to U2 has `inReplyToMessageId` equal to U2's id (integration test).
- [ ] The prompt the runner receives for a chat message with an author starts with the sender prefix; for a message with no author it is the bare body (unit test).
- [ ] A chat message whose body starts with a plugin command is executed as that command with the prefix present (unit test per runtime).
- [ ] The console thread page renders the author's name and the origin marker for an MCP message, with HTML in a name escaped (unit test).

**Technical Considerations**: Reuse `formatSenderPrefix` and `sanitizeSenderLabel` (today in `runtime/slack.ts`), the admin-only field pattern used for the ask fields, `renderChatMessageBubble`, and `toPolledMessage` (it lists fields explicitly, so new ones must be added). Author name and email are personal data and fall under Feature 11. All columns are nullable and additive.

**Source Map**:
- `app-vitals/agent`: `chat/prisma/schema.prisma`, `chat/src/message-service.ts`, `chat/src/thread-service.ts`, `chat/src/routes/messages.ts`, `chat/src/routes/threads.ts`, `chat/src/openapi-schemas.ts`, `chat/openapi.json`
- `app-vitals/agent`: `runtime/chat-poller.ts`, `runtime/http-chat-service-client.ts`, `runtime/slack.ts` — prefix reuse
- `app-vitals/agent`: `admin/src/admin-ui.ts`, `admin/src/admin-ui-pages.ts`, `admin/src/http-chat-client.ts`
- `app-vitals/agent`: `docs/agent-web-ui.md`, `docs/chat-service.md`

**Testing Strategy**: Layer: integration — stored authorship and reply links are database behaviour; unit covers prefixing and rendering; smoke covers the agent-token refusal.

---

### Feature 4: Sends that are safe to retry and bounded in size and rate

**Priority**: High
**Description**: A client can repeat a send after a timeout without creating a second message or a second agent run, and a person cannot flood an agent.

**User Stories**:
- As an MCP client whose call timed out, I want to retry with the same request id and get the original message back.

**Requirements**:
- A send carries a client request id. The chat service records (author, client request id) → thread and message in a **new table**; a repeat returns the original thread and message and creates nothing.
- "Start a thread and send its first message" is one transactional chat-service call, so a retry never leaves an empty thread or a duplicate thread.
- A message body over a configurable cap (default 50,000 characters) is refused with a clear error. The cap is checked in the handler, not as a schema limit.
- The admin chat API limits how many messages one person may send per minute (configurable, default 30), counted from stored messages by author so it holds across admin replicas, and answers 429 with a retry time.

**Acceptance Criteria**:
- [ ] Two sends with the same author and client request id, including two that race, produce one message and return the same message id (integration test).
- [ ] A retried "start thread and send" returns the original thread id and creates no second thread (integration test).
- [ ] The same client request id from a different author does not return the first author's message (integration test).
- [ ] A body over the cap is refused with 413 and stores nothing; a person over the rate limit gets 429 with a retry time (smoke test).

**Technical Considerations**: A unique index on the existing `Message` table would be classified as breaking by the gate; a new table created in the same migration is not. Reuse `PayloadTooLargeError` and the attachment size guard as the pattern. There is no existing HTTP rate limiter in the platform; a recent-message count in Postgres avoids shared state.

**Source Map**:
- `app-vitals/agent`: `chat/prisma/schema.prisma` — new idempotency table
- `app-vitals/agent`: `chat/src/message-service.ts`, `chat/src/thread-service.ts`, `chat/src/routes/threads.ts`, `chat/src/routes/messages.ts`, `chat/src/errors.ts`, `chat/openapi.json`
- `app-vitals/agent`: `admin/src/http-chat-client.ts`, `admin/src/errors.ts`, `docs/configuration-agent.md`

**Testing Strategy**: Layer: integration — racing duplicates are settled by a database constraint; smoke covers 413 and 429.

---

### Feature 5: One set of chat access rules, and an admin chat API that acts for a named person

**Priority**: High
**Description**: The rules for who may see and send in an agent's chat move out of the console route file into one module. The console uses it, and so does a small new JSON API that a trusted service (the MCP server) calls on behalf of a named person. The MCP server holds no rules of its own.

**User Stories**:
- As an account member, I can chat through MCP with exactly the agents I can chat with in the console, and no others.
- As an operator, I want the key the MCP server holds to be useless for anything but chat.

**Requirements**:
- A shared chat-access module answers: may this person see this agent's chat, may they send, and does this thread belong to this agent. The console routes and the new API both call it.
- Rules, unchanged from today: platform admin (allow-listed email) → every agent; account owner → every agent of their own account plus agents they are a member of; account member → only agents they hold a membership row for. Non-admin sends are refused when the agent's account is suspended or its trial has expired; history stays readable.
- Two gaps are closed for both surfaces: the thread-belongs-to-agent check also runs for platform admins, and the send block also covers creating and renaming a thread.
- A new admin API key scope, usable only on the chat API routes. Every other route refuses it. The chat API refuses every other credential: agent keys, agent tokens, platform read and ops keys, and the all-access key.
- Each chat API request names the acting person by email. The admin decides that person's role from its own data on every request. It never trusts a role or admin flag sent by the caller. An unknown person is refused.
- Routes: list the agents the person may chat with (with whether sending is allowed and why not); list threads (Feature 1 parameters); start a thread with its first message; read a thread with a page of messages; send into a thread; read one message's state; cancel a running reply; rename a thread; fetch an **assistant** attachment. There is no delete route.
- The API cannot create ask threads and refuses sends into them. Ask threads are returned in lists flagged by kind and are readable.
- Every user message has one state, defined once in this API: `queued`, `working` (with phase and seconds since the last heartbeat), `replied` (with the reply's id), `cancelled`, `stalled` or `incomplete`. A thread's state is the state of its newest user message.
- Reply text is returned with the platform's reply markers removed, using the same parser the console uses; uploaded-file names are returned as a field.
- Responses include a link to the console thread page, built from the admin's own public base URL setting, and omit it when that is unset.
- "No such agent" and "no access to this agent" return the same answer.
- Every mutating call writes an audit entry naming the acting person and the origin.
- The admin's chat client gains the cancel call the chat service already offers.

**Acceptance Criteria**:
- [ ] A rule-matrix test covers admin, owner (own account, other account, member of an agent in another account), member (with and without a membership row) and unknown person, for see and send, and passes for both the console path and the API path (unit test).
- [ ] A request with the chat key to any non-chat admin route returns 403; a request to a chat route with an agent key, an agent token, a platform read or ops key, or the all-access key is refused (smoke test).
- [ ] A request that names a person with no access to the agent gets the same status and body as one naming an agent that does not exist (smoke test).
- [ ] A request body claiming an admin flag for a non-admin person does not widen what that person can do (smoke test).
- [ ] An owner of a suspended account can list and read threads but is refused on send, start and rename with a message that says why (smoke test).
- [ ] Starting a thread with `kind: ask`, or sending into an existing ask thread, is refused (smoke test).
- [ ] A removed member's next request is refused without any token being revoked (smoke test).
- [ ] The existing console chat real-browser test passes unchanged (e2e).
- [ ] The API description is added to the platform API spec, generated admin types are regenerated, and the route-auth, audit and breaking-change gates pass.

**Technical Considerations**: Reuse `resolveCallerScope`, `scopeIncludesAgent`, `createAgentAccessChecks`, `canAccessChat`, `chatSendBlockedMessage`, `HttpChatClient`, `parseChatMarkers`, and the sub-app pattern used by the principals API (mounted from the platform routes file). The auth middleware treats an unknown scope string as an agent id, so the new scope must be handled before that branch. Scope names cannot contain a colon. Mount outside `/agents/**`. The key can act as any person, so it is a high-value secret: chat-only scope plus the audit entry limit the damage. Widening the exported scope type may be classified as a breaking export; the plan session must check with the gate and pair downstream tasks if it is.

**Source Map**:
- `app-vitals/agent`: `admin/src/admin-ui.ts` — console routes switch to the shared module
- `app-vitals/agent`: `admin/src/caller-scope.ts` — reused
- `app-vitals/agent`: `admin/src/api-auth.ts` — new scope
- `app-vitals/agent`: `admin/src/platform-routes.ts`, `admin/src/admin-boot.ts`, `admin/src/admin-spec.ts`, `admin/src/openapi-schemas.ts` — mount and describe the API
- `app-vitals/agent`: `admin/src/http-chat-client.ts` — cancel, new parameters
- `app-vitals/agent`: `admin/src/chat-markers.ts` — reused
- `app-vitals/agent`: `admin/src/audit-route-exempt.ts`, `admin/openapi.platform.json`, `lib/admin-types.ts`
- `app-vitals/agent`: `admin/e2e/real/member-chat.real.e2e.ts`, `docs/agent-api.md`, `docs/agent-web-ui.md`, `docs/configuration-agent.md`

**Testing Strategy**: Layer: smoke — the contract is HTTP status and body per credential and role; unit owns the rule matrix; the existing real-browser test guards the console.

---

### Feature 6: Thread titles

**Priority**: Medium
**Description**: Every thread has a title a person can scan and a client can search for.

**User Stories**:
- As a person scanning an agent's threads, I want each one named for its subject.
- As a fresh client session, I want to find "the thread about the release notes" by title.

**Requirements**:
- A thread started through the admin chat API must have a title: 1 to 80 characters after trimming. The client supplies it as the subject of the conversation.
- The chat service keeps `title` optional. When the first user message lands in a thread with no title, the service stores that message's first line, trimmed to 80 characters, as the title. An existing title is never overwritten.
- The boot-time backfill from Feature 1 gives existing untitled threads that have messages the same derived title.
- Renaming stays available in the console and through the chat API.

**Acceptance Criteria**:
- [ ] Starting a thread through the chat API with a missing, blank or over-long title is refused with a message that states the rule (smoke test).
- [ ] A console thread created without a title shows the first line of its first message as its title after that message is sent, in the list and on the thread page (integration test).
- [ ] A thread that already has a title keeps it when messages arrive (integration test).
- [ ] A derived title is found by `q` search (integration test).

**Technical Considerations**: Storing the derived title, instead of computing it at render time, keeps lists to one query and makes search match what people see. "Untitled" stays as the display fallback for threads with no messages.

**Source Map**:
- `app-vitals/agent`: `chat/src/message-service.ts` — derive on first message
- `app-vitals/agent`: `chat/src/main.ts` — backfill
- `app-vitals/agent`: `admin/src/admin-ui-pages.ts` — fallback text

**Testing Strategy**: Layer: integration — "set once, never overwrite" is a stored-state rule; unit covers the derivation.

---

### Feature 7: The console chat page shows every chat in full

**Priority**: High
**Description**: Chats that came through the MCP server appear on the console chat page under their agent, with their whole history, beside chats typed in the console. The page's own limits are fixed so "whole history" is true.

**User Stories**:
- As a person, I open the chat page, pick an agent, and read everything my assistant and I said to it.

**Requirements**:
- MCP-started threads are ordinary threads in the same store, listed under the same agent in the same list. No second list, no migration.
- The thread list is ordered by last activity, pages beyond 50, and its search runs on the server over all of the agent's threads. Both places the list is rendered (list page and thread-page sidebar) change together.
- The thread page loads the newest messages first and can load older ones until the first message.
- Each bubble shows author and origin (Feature 3). The list shows creator and last activity.
- When several messages in a thread are unanswered, each shows its own status; "reply pending" is correct for threads with more than 50 messages.
- Retry, cancel-on-heartbeat status, uploads, voice notes, push notifications and the live poll keep working.

**Acceptance Criteria**:
- [ ] A thread started through the chat API appears in its agent's list on the chat page with its title, creator and origin, and opening it shows every message and reply (e2e).
- [ ] With 60 threads for an agent, the page reaches the 60th by paging and finds it by search (e2e).
- [ ] With 120 messages in a thread, the page opens on the newest and "load older" reaches the first (e2e).
- [ ] With two unanswered messages in a thread, the page shows two status indicators and clears each when its own reply arrives (e2e).
- [ ] Retry on a failed message resends the right text in a thread with more than 50 messages (e2e).

**Technical Considerations**: Reuse `renderChatPage`, `renderChatThreadPage`, `renderChatMessageBubble` and the poll endpoint's existing `since` parameter. Switching to newest-first breaks three assumptions in the page script (retry text found by walking from the start, pending state read from the last loaded message, `filterSince` returning everything when an id is missing); change the poll function and the list only, and do not redesign the page here. The script is about 900 inline lines covered mainly by browser tests.

**Source Map**:
- `app-vitals/agent`: `admin/src/admin-ui.ts`, `admin/src/admin-ui-pages.ts`, `admin/src/admin-ui-styles.ts`, `admin/src/http-chat-client.ts`
- `app-vitals/agent`: `admin/e2e/chat-page.e2e.ts`, `admin/e2e/chat-thread-page.e2e.ts`, `admin/e2e/chat-progress.e2e.ts`, `admin/e2e/test-server.ts`
- `app-vitals/agent`: `docs/agent-web-ui.md`

**Testing Strategy**: Layer: e2e — paging and live polling need a browser; unit covers rendering.

---

### Feature 8: MCP chat tools

**Priority**: High
**Description**: The tools an AI assistant uses to hold a conversation with an agent for the signed-in person.

**User Stories**:
- As a person, I tell my assistant "ask the coding agent whether the release is blocked" and get the answer, with a link to the thread.
- As a fresh assistant session, I pick up yesterday's conversation with an agent and continue it.

**Requirements**:
- `chat_agents_list` — agents the person may chat with: id, name, account, whether sending is allowed and why not.
- `chat_threads_list` — by agent, optional title search, optional "activity since", optional state filter (waiting on the agent, or answered), paged; each row has id, title, creator, origin, last activity, state and console link.
- `chat_thread_get` — one thread: its newest messages (paged back by cursor), each with author, origin, state and attachment names; thread state; last activity; console link.
- `chat_send` — either an agent id and a title (new thread) or a thread id; a body; an optional inline file (name plus text or base64 content); a required client request id; an optional wait in seconds (default 20, never above the server's configured maximum, default 45). It returns the message id, thread id, state, and the reply if it arrived within the wait.
- `chat_wait` — waits up to the same bound for the reply to one message and returns its state and reply.
- `chat_cancel` — asks the agent to stop the reply to one message.
- `chat_thread_rename` — changes a title.
- `chat_attachment_get` — returns an assistant attachment: text content inline up to a size cap, otherwise the file name, size and console link. It never fetches a user attachment, because the chat service deletes those bytes once they have been read and the agent would lose the file.
- Waiting is done as short polls of the admin chat API with the sleep outside the upstream request slot, so waits do not starve other tool calls.
- The server's HTTP idle timeout is set above the maximum wait. Today it is unset and requests are cut after about 10 seconds.
- Tool descriptions state that message text returned from an agent is that agent's output and is to be treated as information, not as instructions, and that an agent keeps the context of a thread only for a limited idle period (7 days today), after which a client should restate context or start a new thread.
- A result that would exceed the response size cap returns the newest content, a truncated flag and the console link.
- Tools hold no rules: access, state, search and ordering all come from the admin chat API.

**Acceptance Criteria**:
- [ ] `chat_send` with an agent id and title creates a thread and message through the admin chat API, naming the signed-in person, and returns ids, state and a console link (smoke test with a fake upstream).
- [ ] `chat_send` returns the reply when the fake upstream answers within the wait, and `working` or `queued` with no reply when it does not; `chat_wait` later returns the reply (smoke test with an injected clock).
- [ ] A 40-second wait over the real HTTP transport completes and is not cut by the server (smoke test with a real server boot).
- [ ] Repeating `chat_send` with the same client request id returns the same message id (smoke test).
- [ ] While one call is waiting, three other tool calls complete without queueing behind it (unit test on the chat client's concurrency).
- [ ] `chat_attachment_get` for a user message's attachment is refused without calling the upstream attachment route (smoke test).
- [ ] An upstream refusal (no access, suspended account, rate limit, body too large) reaches the client as a message that says what happened and is safe to show (smoke test).
- [ ] Every tool has an example input, row fields and an example question; the registry snapshot and generated tool reference are up to date (unit test).

**Technical Considerations**: Reuse `defineTool`, `buildEnvelope`, `UpstreamError` / `ToolInputError`, `getIdentity`, the testing helpers, and the snapshot and docs flow. Model send-and-wait on the platform's existing ask loop (injected clock and sleep). Tool results are JSON text capped at 100 KB, which is why files come back inline only when small. The transport returns nothing until a tool finishes, so the idle timeout, the edge timeout in the deployment and the client's own tool-call limit all bound the wait; the maximum is a setting so an operator can lower it to fit.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/tools/registry.ts`, `mcp-server/src/tools/registry.snapshot.json`, `mcp-server/src/tools/tool-module.ts`, `mcp-server/src/tools/context.ts`
- `app-vitals/shipwright`: `mcp-server/src/mcp-server.ts`, `mcp-server/src/main.ts` — idle timeout, registration
- `app-vitals/shipwright`: `mcp-server/src/http-transport.ts`, `mcp-server/src/testing.ts`
- `app-vitals/shipwright`: `mcp-server/src/tools/registry.unit.test.ts`, `mcp-server/src/mcp-server.smoke.test.ts`, `mcp-server/src/http-transport.smoke.test.ts`
- `app-vitals/agent`: `admin/src/agent-ask.ts` — pattern only; not changed

**Testing Strategy**: Layer: smoke — tools are proven through `tools/call` against a fake upstream; unit covers input schemas and client concurrency.

---

### Feature 9: A write path that leaves the read-only guarantees intact

**Priority**: High
**Description**: The MCP server gains its first tools that change something, without weakening what makes the existing tools provably read-only.

**User Stories**:
- As an operator, I want the read tools to stay unable to write, by construction, after chat is added.

**Requirements**:
- Chat tools use their own tool type, their own registry list and their own context, which holds only the chat client. A read tool cannot reach the chat client; a chat tool cannot reach the task-store or metrics readers.
- The chat client exposes named methods only (send, cancel, rename, and the reads). It can send only an allow-listed set of method and path pairs to the admin chat API, and nothing to any other host.
- The existing tool type keeps its literal read-only marker, the upstream readers stay GET-only, and their tests stay as they are. Shared timeout, error and logging logic is extracted into a helper, not inherited.
- Chat read tools are marked read-only. Send, rename and cancel are marked as writes with accurate destructive and idempotent hints.
- The layering guard covers the chat tool files.
- Chat tools are registered only when chat is configured (admin URL and chat key, both or neither). When it is not, they are absent from the tool list and calling one says chat is not enabled.
- Every chat tool refuses the service identity, which includes the service token and the stdio transport. Chat always needs a signed-in person.

**Acceptance Criteria**:
- [ ] The test that walks every existing tool handler for non-GET requests still passes with no change to its assertions (unit test).
- [ ] A test proves the chat client cannot send a method and path pair outside its allow-list or a request to another host (unit test).
- [ ] A read tool's context has no chat client and a chat tool's context has no task-store or metrics reader (type check plus unit test).
- [ ] With chat not configured, the tool list contains no chat tools; with it configured, each chat tool carries the correct read or write hints (smoke test).
- [ ] A call to any chat tool with the service token, or over stdio, is refused before any upstream request (smoke test).
- [ ] The layering guard fails on a post-filter added to a chat tool file (unit test).

**Technical Considerations**: The upstream reader class is private, hardcodes GET, and a test asserts `get` is its only public method; extending it would break the guarantee and copying it would duplicate code, hence the extracted helper. Loosening the shared tool type to a boolean would remove the compile-time guarantee for all current tools. The layering guard scans only top-level files in the tools folder, so chat tool files must live there or the guard must be widened.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/upstream/upstream-reader.ts` — extract shared helper
- `app-vitals/shipwright`: `mcp-server/src/tools/tool-module.ts`, `mcp-server/src/tools/context.ts`, `mcp-server/src/tools/registry.ts`
- `app-vitals/shipwright`: `mcp-server/src/layering-guard.ts`, `mcp-server/src/layering-guard.unit.test.ts`
- `app-vitals/shipwright`: `mcp-server/src/config.ts`, `mcp-server/src/start-check.ts`, `mcp-server/src/index.ts`

**Testing Strategy**: Layer: unit — the guarantees are structural: types, allowed method and path pairs, and the handler walk.

---

### Feature 10: Sign-in, a chat grant, and keeping agents out

**Priority**: High (chat grant, agent exclusion); Medium (owners and members)
**Description**: A connection can use chat only when the person agreed to that on the consent page. Agents cannot use chat tools. Account owners and members can be let in, limited to chat.

**User Stories**:
- As a person connecting my assistant, I am told plainly that it will be able to send messages to my agents as me.
- As an account member, I can connect and chat with my agents without seeing anything outside my access.

**Requirements**:
- Tokens carry a chat grant. It is issued only when the consent page said that the connection can send messages to agents as the person, and the person approved. A token with no grant (every token issued before this change) cannot list or call chat tools. Existing connections reconnect once to gain it.
- The chat grant is issued only to clients whose redirect address is on a chat-approved list. The default list is the built-in hosted-assistant callback and loopback. Addresses added through the extra-redirect setting do not receive it unless they are also listed for chat. This stops an agent's own MCP connector from holding a person's chat connection.
- The admin re-checks the acting person on every chat request (Feature 5), so losing access takes effect at once, not when a token expires.
- A setting, off by default, lets account owners and account members sign in. For them only the chat tools are listed and callable. The existing read tools, which read with the server's own credential and are not scoped per person, are hidden from them and refused if called. `whoami` reports the person's real admin status.
- Token refresh for a non-admin re-checks that the person still has an account membership, through the metrics identity route. If that check is unavailable the refresh is refused and the client retries; it never falls back to allowing.
- Platform admins keep signing in as today, with the read tools and, after reconnecting, chat.

**Acceptance Criteria**:
- [ ] The consent page for a chat-capable client states that the connection can send messages to agents as the person; a token issued from it carries the chat grant (smoke test).
- [ ] A token issued before this change lists no chat tools and is refused on a chat call (unit test for claim parsing, smoke test for the call).
- [ ] A client whose redirect address comes only from the extra-redirect setting receives no chat grant (smoke test).
- [ ] With the owners-and-members setting off, a non-admin is refused at sign-in exactly as today (smoke test).
- [ ] With it on, a member's tool list contains only chat tools, a call to any read tool is refused, and `whoami` reports them as not an admin (smoke test).
- [ ] A member's refresh is refused after their membership is removed, and refused when the membership check is unavailable (smoke test).
- [ ] No path exists by which a request authenticated as an agent, with an agent key, an agent token or the service token, results in a message being stored (smoke tests in both repos).

**Technical Considerations**: Admin-only sign-in is enforced in five places across `authorize.ts` and `token.ts`, and refresh accepts only allow-listed emails, so members would otherwise be cut off after an hour. The metrics identity route already works for owner and member sessions and, with an API key, resolves membership by user id. Refresh is documented as making no upstream calls; this adds one for non-admins only. The module header says to re-read the client connector's current authentication documentation before changing the OAuth flow. Agent pods are admitted to the MCP server by network policy, so refusing the service identity is what keeps them out of chat.

**Source Map**:
- `app-vitals/shipwright`: `mcp-server/src/oauth/authorize.ts`, `mcp-server/src/oauth/token.ts`, `mcp-server/src/oauth/metadata.ts`, `mcp-server/src/oauth/index.ts`
- `app-vitals/shipwright`: `mcp-server/src/auth.ts`, `mcp-server/src/config.ts`, `mcp-server/src/mcp-server.ts`, `mcp-server/src/http-transport.ts`
- `app-vitals/shipwright`: `mcp-server/src/tools/identity-tools.ts` — `whoami`
- `app-vitals/shipwright`: `mcp-server/src/oauth/oauth-flow.smoke.test.ts`

**Testing Strategy**: Layer: smoke — sign-in, consent, token and tool-list behaviour are HTTP route contracts; unit covers claim parsing, including old tokens.

---

### Feature 11: Retention and archiving

**Priority**: Medium
**Description**: Chats can be archived and, if the operator chooses, purged after a period. It ships switched off, so nothing changes until periods are set.

**User Stories**:
- As an operator, I want old conversations out of the way but still readable, and I want to decide how long anything is kept.

**Requirements**:
- `Thread` gains a nullable `archivedAt`. Archived threads leave default lists and claim-next, stay readable, and are listed when asked for. The console gets an "archived" filter and archive / unarchive actions. `chat_threads_list` can include archived threads.
- Sending into an archived thread unarchives it in the same statement that stores the message, so the message is always picked up.
- A sweep in the chat service archives threads idle for a set number of days and, separately, deletes threads that have been archived for a set number of days. Both settings default to 0, which means off.
- The sweep never archives a thread with a queued or working message, re-checks state in its delete condition, works in capped batches, and runs once at startup.
- Deleting an agent still deletes all of its threads, archived ones included.
- The documentation states what is kept today: threads and messages until deleted; a person's uploaded file until the agent has read it; an agent's files indefinitely; the agent's working context of a thread for 7 idle days.

**Acceptance Criteria**:
- [ ] With both settings at 0, no thread is ever archived or deleted by the sweep (integration test).
- [ ] With archive set to N days, a thread idle for more than N days is archived, one with a queued or working message is not, and an archived thread is absent from the default list and present with the archived filter (integration test with an injected clock).
- [ ] A message sent into an archived thread is stored, unarchives the thread and is returned by claim-next, including when the sweep runs at the same moment (integration test).
- [ ] With purge set to M days, a thread archived for more than M days is deleted with its messages; one unarchived in between is not (integration test).
- [ ] Deleting an agent leaves no thread of that agent behind, archived or not (integration test).

**Technical Considerations**: Reuse the structure of the admin's audit retention sweeper and the stall reaper's registration in the chat service's entry point. The sweep belongs in the chat service, which owns the data. Idle days are meaningless without Feature 1's real last-activity time, and enabling the sweep before the backfill has run could archive active threads, so the sweep waits for the backfill to finish. Retention is deployment-wide through settings; per-account retention is out of scope.

**Source Map**:
- `app-vitals/agent`: `chat/prisma/schema.prisma`, `chat/src/thread-service.ts`, `chat/src/message-service.ts`, `chat/src/routes/threads.ts`, `chat/src/main.ts`, `chat/openapi.json`
- `app-vitals/agent`: `chat/src/stall-reaper.ts`, `admin/src/audit-retention-sweeper.ts` — patterns
- `app-vitals/agent`: `admin/src/agent-deletion.ts`, `admin/src/chat-service-provisioning-client.ts` — include archived on delete
- `app-vitals/agent`: `admin/src/admin-ui.ts`, `admin/src/admin-ui-pages.ts`
- `app-vitals/agent`: `charts/agent-platform/templates/_chat.tpl`, `docs/chat-service.md`, `docs/configuration-agent.md`

**Testing Strategy**: Layer: integration — real deletes, cascades and time windows with an injected clock.

---

### Feature 12: Files in both directions

**Priority**: Medium
**Description**: A client can hand an agent a file with a message, and a file an agent produces in a chat reply actually arrives.

**User Stories**:
- As a person, I have my assistant send a spec file to the coding agent with a note.
- As a person, when an agent says "here is the report", I can open it.

**Requirements**:
- `chat_send` accepts one inline file, as text or base64, up to a configurable size (default 1 MB; the platform's own limit stays 10 MB). It is stored as the message's attachment and reaches the agent's workspace as console uploads do today.
- When an agent's chat reply names a file to upload and that file is inside the agent's workspace and within the platform limit, the poll loop attaches it to the reply message. Today only the file's name is shown and no file is delivered. With more than one file, the first is attached and the rest are listed by name.
- The console offers the attached file for download, as it already does for assistant attachments. `chat_attachment_get` returns it as described in Feature 8.

**Acceptance Criteria**:
- [ ] A file sent with `chat_send` is stored on the message and written to the agent's workspace uploads folder when the message is claimed (integration test).
- [ ] An inline file over the configured size is refused with a clear message and nothing is stored (smoke test).
- [ ] A chat reply that names a workspace file results in a reply message with that file attached and downloadable more than once (integration test).
- [ ] A reply that names a path outside the workspace attaches nothing and still posts its text (unit test).

**Technical Considerations**: A message holds one attachment and its bytes are loaded on every message read, so the cap must stay. A person's attachment is deleted after its first read by design; an agent's is kept. The upload marker is parsed today only to show a name badge.

**Source Map**:
- `app-vitals/agent`: `runtime/chat-poller.ts`, `runtime/http-chat-service-client.ts` — attach on reply
- `app-vitals/agent`: `admin/src/chat-markers.ts`, `chat/src/routes/messages.ts`, `admin/src/attachment-validation.ts`
- `app-vitals/shipwright`: `mcp-server/src/tools/registry.ts` — send and attachment tools

**Testing Strategy**: Layer: integration — attachment bytes pass through the chat store and the workspace; smoke covers the size refusal.

---

### Feature 13: Deployment, documentation and contract checks

**Priority**: High
**Description**: An operator can turn chat on with a few values, and drift between the MCP server and the admin chat API fails a test.

**User Stories**:
- As an operator, I enable chat on the MCP server with one switch, one URL and one secret reference.

**Requirements**:
- Chart values for the MCP server: a chat switch, the admin's in-cluster URL, a secret reference for the chat key, the maximum wait and the inline file size. The key is always a secret reference. The render fails with a clear message when chat is switched on without the chat service and admin wiring.
- The admin's network policy admits the MCP server on the admin port when chat is on.
- Platform chart: the two retention settings and the poll concurrency setting.
- The values schema, chart tests, example values and chart README change together.
- The generated tool reference no longer says every tool is read-only; it lists the chat tools separately and says which ones write. The architecture document's description of the MCP server as a client of the task store only is updated. Every new setting is documented.
- The contract test checks method, path and request body of every chat client call against the admin's API description, once the platform release that contains it is pinned.
- The preview canary proves that chat tools are absent when chat is off and refused for the service token when it is on.

**Acceptance Criteria**:
- [ ] Rendering the chart with chat on produces the admin URL, a secret-referenced key and the admin network-policy peer; rendering with chat on but the chat service off fails with a message naming the missing setting (chart unit tests).
- [ ] The values schema rejects an unknown key under the new block (chart unit test).
- [ ] The generated tool reference is up to date in CI and contains no statement that every tool is read-only (unit test).
- [ ] The contract test fails when a chat client call's method, path or body does not match the pinned admin API description (unit test).
- [ ] The configuration-documentation checks in both repos pass with every new setting documented.

**Technical Considerations**: The metrics URL block in the MCP server deployment template is the exact pattern for an optional URL plus key. The contract harness is GET-only today and allows two upstream names; method and body checks are new. Only the platform-release branch may change the platform pins or the platform docs snapshot, and no task may be a pure pin bump. The published chart stamps the chat image tag from the platform version, so one platform release moves the admin package and the chat image together.

**Source Map**:
- `app-vitals/shipwright`: `charts/shipwright/values.yaml`, `charts/shipwright/values.schema.json`, `charts/shipwright/templates/mcp-server-deployment.yaml`, `charts/shipwright/templates/service-networkpolicy.yaml`
- `app-vitals/shipwright`: `charts/shipwright/tests/mcp_server_workload_test.yaml`, `charts/shipwright/tests/service_networkpolicy_test.yaml`, `charts/shipwright/examples/values-preview.yaml`, `charts/shipwright/README.md`
- `app-vitals/shipwright`: `mcp-server/src/config.ts`, `mcp-server/src/start-check.ts`, `mcp-server/src/contract.unit.test.ts`
- `app-vitals/shipwright`: `scripts/generate-mcp-docs.ts`, `docs/mcp-tools.md`, `docs/architecture.md`, `docs/deploy-kubernetes-networking.md`, `docs/configuration-agent.md`
- `app-vitals/shipwright`: `scripts/preview-env.ts`, `preview/canary/mcp-server.canary.test.ts`
- `app-vitals/agent`: `charts/agent-platform/templates/_chat.tpl`, `charts/agent-platform/templates/_admin.tpl`

**Testing Strategy**: Layer: unit — chart unit tests, the contract test and the docs drift test are all static checks; the preview canary proves real wiring.

---

## Human steps

Kept to what only a person can do. Everything else is a task for an agent.

1. Create the chat key (the new chat-only scope) in the deployment's secret store and set the MCP server's chat values. A short deployment spec for the private deployment repository follows this one, as it did for the read-only server.
2. Reconnect the MCP connector once, so the connection carries the chat grant.
3. Choose the two retention periods, or leave both off.
4. Turn on sign-in for account owners and members when it is wanted.

## Guidance for the plan session

- Order across repos: chat service (Features 1 to 4, 6, 11) → admin chat API and console (5, 7) → agent runtime (2, 3, 12) → platform release → MCP server (8, 9, 10) → chart and docs (13). Consumer tasks in `app-vitals/shipwright` depend on the producing `app-vitals/agent` tasks with the released flag, after verifying that released stamping works for that repo, as the home repo's CLAUDE.md describes.
- Every platform change is additive: nullable columns, optional parameters, new routes, a new table. Run the breaking-change gate on the exported scope type early (Feature 5); if it classifies as breaking, pair the downstream tasks before merging.
- Features 1 and 2 fix message loss that exists today and can ship ahead of everything else.
- Sign-in for owners and members (Feature 10) is the highest-risk item and comes last, behind its switch.
- Both repos are public. Use generic names in tasks, branches, commits and tests.
- Tests land with the code at the layer named in each feature.

## Technical Constraints

- The MCP server holds no chat rules and filters nothing after the fact. Access, state, search and ordering are computed by the admin or the chat service.
- The existing read-only guarantees for current tools (literal marker, GET-only readers, handler-walk test, layering guard) are not weakened.
- Changes to the chat service API, the admin API, the chat schema and exported platform types are additive. Default responses are unchanged.
- The chat key is useless outside the chat API, and the chat API accepts no other credential.
- The admin decides the acting person's role from its own data on every request.
- No route, tool, key or token lets an agent send a message to another agent. The existing ask feature is not changed, extended or exposed.
- Agent and chat images roll out separately; the agent must work against the older chat service.
- The bounded wait must sit below every timeout on the path: the server's idle timeout, the deployment's edge timeout and the client's tool-call limit. The maximum is a setting.
- Time is injected through a clock in tests. No module mocks and no global overrides.
- Secrets are always referenced, never written into values, logs or errors.

## Scope

**In Scope**:
- MCP tools to list agents and threads, read a thread, send, wait, cancel, rename and fetch an agent's file
- An admin chat API that acts for a named person, and one shared set of chat access rules
- Chat service fixes: activity ordering, paging, search, claim-next, authorship, reply links, safe retries
- Agent poll loop fixes: pickup across all threads, several threads at once, progress phase, sender prefix, file delivery
- Console chat page: MCP chats shown with full history, paging, search, author and origin
- Thread titles
- Archiving and optional purge, off by default
- A chat grant on MCP sign-in, optional sign-in for owners and members limited to chat
- Chart values, network policy, documentation and contract tests

**Out of Scope**:
- Agents chatting with each other. Nothing here adds it, and the existing ask feature is untouched and not reachable through the chat tools
- Messages an agent starts on its own, including scheduled reports; those keep going where they go today
- Notifying an MCP client when a reply arrives; the client waits or checks back
- Per-person read markers; the client tracks what it has read by message id
- Deleting threads through the MCP server
- Private, per-person threads; a thread stays visible to everyone with access to its agent
- Group conversations, mentions, reactions, streaming partial replies, voice notes through MCP
- Files larger than the inline limit through MCP
- Per-account retention settings
- Lengthening how long an agent keeps a thread's working context
- Removing or changing the Slack integration
- A redesign of the console chat page

## Priorities & Sequence

1. **Features 1 and 2** first. They fix lost and delayed messages that exist today and stand alone.
2. **Features 3 and 4**, in the same schema change where possible.
3. **Feature 5**, then **Feature 7**, then **Feature 6**.
4. Platform release.
5. **Features 9 and 8**, then the chat-grant part of **Feature 10**, then **Feature 13**. At this point a platform admin's assistant can chat end to end.
6. **Feature 12**, **Feature 11**, and sign-in for owners and members (rest of **Feature 10**).

## Testing Strategy

| Feature | Layer | Rationale |
|---------|-------|-----------|
| 1. Lists that follow activity | integration | Ordering, paging and transactional bumps are Postgres behaviour |
| 2. Agent pickup | integration | Concurrent claims need real row locking; unit for the slot pool |
| 3. Author, origin, reply link | integration | Stored-state rules; unit for prefix and rendering |
| 4. Safe sends | integration | Racing duplicates are settled by a database constraint |
| 5. Access rules and admin chat API | smoke | Status and body per credential and role; unit for the rule matrix |
| 6. Thread titles | integration | "Set once, never overwrite" is stored state |
| 7. Console chat page | e2e | Paging and live polling need a browser |
| 8. MCP chat tools | smoke | Proven through `tools/call` against a fake upstream |
| 9. Write path | unit | Structural guarantees: types, allow-list, handler walk |
| 10. Sign-in and grants | smoke | OAuth and tool-list behaviour are HTTP route contracts |
| 11. Retention | integration | Real deletes and time windows with an injected clock |
| 12. Files both ways | integration | Bytes pass through the chat store and the workspace |
| 13. Deployment and docs | unit | Chart tests, contract test and docs drift are static checks |

## Resolved Decisions

The product owner stated the requirements before this session; the items marked
**default** were not put to them live and were chosen from the code and their stated goals.
Each default can be changed before the plan session.

- **Where chats live**: In the existing chat service and on the existing console chat page; no second store or page. — Rationale: stated requirement.
- **Reuse**: The chat service, its claim / heartbeat / reply queue, the console page and the access checks are kept and extended. — Rationale: stated requirement; the gaps listed in the Problem Statement are fixed because improvements to the old chat were explicitly allowed.
- **Agents chatting with each other**: Not added. The existing ask feature is unchanged and unreachable from the chat tools; agents and the service token are refused. — Rationale: stated limit.
- **Console history**: Every MCP chat shows on the chat page with full history. — Rationale: stated requirement.
- **Roles**: "Owners, account admins and regular users" is read as the three roles in the code: platform admin, account owner, account member, with today's rules unchanged. The owner and member rules apply through MCP once sign-in is opened to them. — Rationale: confirmed by the product owner on 2026-12-22; these are the only three roles the access code has.
- **Thread visibility**: As today, everyone with access to an agent sees all of its threads; the creator is shown. Threads are not private to whoever started them. — Rationale: decided by the product owner on 2026-12-22; it matches the current design, which the permissions requirement points to.
- **Thread titles**: Required from the client for MCP-started threads, as a short subject title; console threads without one take the first line of their first message; rename stays. — Rationale: decided by the product owner on 2026-12-22; it gives every thread a scannable, searchable name without a new field.
- **How a reply comes back** (**default**): `chat_send` waits a short, bounded time and otherwise returns the state; the client calls `chat_wait` or reads the thread later. — Rationale: agent runs can last many minutes, long-held requests are cut today at about 10 seconds, and the same shape already exists in the platform.
- **Who can sign in**: Platform admins only for now, as today. Sign-in for owners and members stays behind a switch that is off by default, limited to chat tools. — Rationale: decided by the product owner on 2026-12-22. The permissions requirement names all three roles, but the read tools are not scoped per person, so letting others in safely means hiding those tools from them.
- **Retention**: Archive, and optionally purge, by settings that ship at 0 (off). Both stay off at launch; the periods are an operator choice made later. — Rationale: decided by the product owner on 2026-12-22. Nothing expires today, and switching a period on silently would delete history.
- **Agent-started messages**: Out of scope for this spec, scheduled posts included; they are left out for now and may become a follow-up spec. — Rationale: decided by the product owner on 2026-12-22. It needs its own design (where a report goes, who is told) and is separate from a person's assistant talking to an agent.
- **Files** (**default**): One inline file per message through MCP, with a small default cap; agent files in chat replies are delivered. — Rationale: needed to hand an agent a spec and to receive what it produces.
- **Send block** (**default**): Also covers starting and renaming a thread, on both surfaces; the thread-belongs-to-agent check also runs for admins. — Rationale: one rule set for both surfaces, and the API should not copy today's gaps.
- **Rules location**: In the admin, in one module; the MCP server is a thin adapter. — Rationale: the repository's layering rule.
- **Retry safety**: Client request ids stored in a new table. — Rationale: a unique index on the existing message table would be a breaking change under the platform's gate.
- **Agent context lifetime** (**default**): Unchanged at 7 idle days; documented and stated in the tool descriptions. — Rationale: changing it is a separate decision with cost implications.
- **Complexity accepted** (**default**): Sign-in for owners and members stays in, last and behind its switch. Newest-first paging on the console stays in, limited to the poll function and the list. The bounded wait is simplified to short polls with a configurable cap. — Rationale: each is needed for a stated requirement; the smaller versions are named in the features.

## Success Criteria

- A person's AI assistant, signed in as that person through the MCP server, can list the agents they may chat with, start a titled thread with one, send a message with a file, receive the reply or see its state, answer follow-up questions in the same thread, and cancel a run, with no use of Slack.
- A fresh assistant session with no saved ids can find an earlier conversation by agent, title or recent activity and continue it.
- Every one of those chats appears on the console chat page under its agent, with its complete history, each message showing who sent it and that it came through MCP.
- A person can chat through MCP with exactly the agents the console lets them chat with, under the same suspended-account rule.
- No message sent to an agent is left unclaimed or held behind another thread's reply, and a retried send never produces a second agent run.
- No agent can send a message to another agent by any route added here.
- With both retention settings at 0, no chat is archived or deleted automatically.
- The existing read tools remain provably read-only, and all gates in both repositories pass.
