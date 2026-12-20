/**
 * task-store/src/prs.smoke.test.ts
 *
 * Smoke tests for the /prs routes via in-process app.request().
 * No real DB — PullRequestService is injected as an in-memory fake.
 *
 * Covers:
 *   - POST /prs/claim → 201 new record
 *   - POST /prs/claim → 409 same commitSha, reviewState !== pending
 *   - POST /prs/claim → 200 reset when commitSha differs (new review cycle)
 *   - POST /prs/:id/complete → reviewState=posted, reviewedAt set
 *   - POST /prs/:id/patch → patchCycles incremented, reviewState=pending
 *   - Agent token scope rejection → 400 on claim with out-of-scope repo
 *   - GET /prs?reviewState=posted filter
 *   - GET /prs?taskId=X is an ignored unknown query param, not a 400 (PTL-3.1)
 *   - GET /prs?offset=N is ignored (offset pagination removed in TPG-3.1)
 *   - PATCH /prs/:id → update fields
 *   - GET /prs/:id → 404 when missing
 *   - POST /prs/:id/heartbeat → updates heartbeatAt
 *   - POST /prs/:id/release → clears claim, reviewState=pending
 *   - POST /prs/:id/findings → persists a finding (source:"review")
 *   - POST /prs/:id/findings → 400 when source:"patch" submits
 *     disposition:"superseded" (server-side authority enforcement)
 *   - POST /prs/:id/findings → 200/201 when source:"patch" submits
 *     disposition:"rejected" or "resolved" (fixed-thread evidence)
 *   - GET /prs/:id → response includes findings: PrFinding[]
 */

import { describe, expect, it } from "bun:test";
import { assertCanAccessPullRequest, type Principal } from "./access-policy.ts";
import { createTaskStoreApp } from "./app.ts";
import type { ScopeResolver } from "./auth.ts";
import { DEFAULT_ACCOUNT_ID } from "./default-account.ts";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.ts";
import type { PrFinding, PullRequest, PullRequestEvent } from "./index.ts";
import type {
  GetEventsResult,
  PullRequestListFilters,
  PullRequestListResult,
  PullRequestServiceLike,
} from "./pull-request-service.ts";
import {
  assertCanCensus,
  assertCanReadCensusCursor,
  type ClaimInput,
  type ClaimNextInput,
  resolveClaimInput,
  resolveClaimNextInput,
} from "./pull-request-service.ts";
import type { SessionServiceLike } from "./session-service.ts";
import type { TaskServiceLike } from "./task-service.ts";
import { scopeOne } from "./test-principal.ts";
import type { TokenServiceLike } from "./token-service.ts";

/** No-op SessionService double — session routes aren't under test here. */
function fakeSessionService(): SessionServiceLike {
  return {
    async list() {
      return { sessions: [], total: 0, limit: 50 };
    },
    async get() {
      return null;
    },
    async update() {
      throw new Error("not implemented");
    },
    async acquirePlanningLock() {
      throw new Error("not implemented");
    },
    async releasePlanningLock() {
      throw new Error("not implemented");
    },
  };
}

// ─── Constants ────────────────────────────────────────────────────────────────

const VALID_TOKEN = "valid-token";
const AGENT_TOKEN = "agent-token";
const ADMIN_REPO = "app-vitals/shipwright";
const SCOPED_REPO = "acme-inc/backend-api";

// ─── Fake builders ────────────────────────────────────────────────────────────

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: "pr-1",
    accountId: DEFAULT_ACCOUNT_ID,
    repo: ADMIN_REPO,
    prNumber: 42,
    staged: false,
    state: "open",
    reviewState: "pending",
    commitSha: null,
    reviewedCommitSha: null,
    patchCycles: 0,
    reviewCycles: 0,
    agentId: null,
    reviewedAt: null,
    patchedAt: null,
    mergedAt: null,
    prCreatedAt: null,
    claimedBy: null,
    claimedAt: null,
    heartbeatAt: null,
    phase: null,
    readyForReviewAt: null,
    readyForPatchAt: null,
    readyForMergeAt: null,
    skipCount: 0,
    lastSkippedAt: null,
    lastCiFailureSignature: null,
    consecutiveCiFailureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as PullRequest;
}

function makeFinding(overrides: Partial<PrFinding> = {}): PrFinding {
  return {
    id: "finding-1",
    prRecordId: "pr-1",
    ref: "src/foo.ts:1",
    disposition: "resolved",
    source: "review",
    evidence: "fixed in follow-up commit",
    at: "2026-08-17T00:00:00.000Z",
    agentId: null,
    createdAt: new Date(),
    ...overrides,
  } as PrFinding;
}

function makeEvent(
  overrides: Partial<PullRequestEvent> = {},
): PullRequestEvent {
  return {
    id: "event-1",
    prRecordId: "pr-1",
    field: "reviewState",
    oldValue: "pending",
    newValue: "in_progress",
    actor: "agent-abc123",
    method: "claim",
    at: "2026-08-17T00:00:00.000Z",
    createdAt: new Date().toISOString(),
    ...overrides,
  } as PullRequestEvent;
}

/** Admin token service (agentId: null). */
function fakeAdminTokenService(): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string) {
      return {
        token: {
          id: "tok-1",
          token: "hash",
          label: label ?? null,
          agentId: null,
          createdAt: new Date(),
          revokedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === VALID_TOKEN ? { id: "tok-1", agentId: null } : null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
}

/** Agent token service — agentId: "agent-1", scoped repos provided via scopeResolver. */
function fakeAgentTokenService(): TokenServiceLike {
  return {
    async create(_principal: Principal, label?: string) {
      return {
        token: {
          id: "tok-2",
          token: "hash",
          label: label ?? null,
          agentId: "agent-1",
          createdAt: new Date(),
          revokedAt: null,
        },
        rawToken: "raw",
      };
    },
    async validate(raw: string) {
      return raw === AGENT_TOKEN ? { id: "tok-2", agentId: "agent-1" } : null;
    },
    async revoke() {
      return null;
    },
    async list() {
      return [];
    },
    async update() {
      return null;
    },
  };
}

function makeScopeResolver(repos: string[]): ScopeResolver {
  return async (agentId: string) => ({
    repos: agentId === "agent-1" ? repos : [],
    accountId: DEFAULT_ACCOUNT_ID,
  });
}

/** Captured args from each fakePrService.claim() call — for asserting phase forwarding. */
interface CapturedClaimCall {
  repo: string;
  prNumber: number;
  commitSha: string;
  claimedBy: string;
  phase?: "review" | "patch" | "merge";
  prCreatedAt?: string;
  authorLogin?: string | null;
  headRef?: string | null;
  title?: string | null;
  authorIsBot?: boolean;
  hasAutomatedLabel?: boolean;
  hasShipwrightLabel?: boolean;
}

/** Captured args from each fakePrService.appendFinding() call. */
interface CapturedAppendFindingCall {
  prId: string;
  ref: string;
  disposition: "resolved" | "superseded" | "rejected";
  source: "review" | "patch";
  evidence: string;
  at?: string;
  agentId?: string;
}

/** Minimal in-memory PullRequestServiceLike fake. */
function fakePrService(
  opts: {
    store?: Map<string, PullRequest>;
    claimResult?: { status: 200 | 201; record: PullRequest } | Error;
    getResult?: PullRequest | null;
    listResult?: PullRequest[];
    claimNextResult?: {
      pr: PullRequest;
      phase: "review" | "patch" | "merge";
    } | null;
    claimCalls?: CapturedClaimCall[];
    appendFindingCalls?: CapturedAppendFindingCall[];
    appendFindingResult?: PrFinding | Error;
    eventsResult?: GetEventsResult | Error;
    getEventsCalls?: Array<{
      prId: string;
      opts?: { limit?: number };
    }>;
    capturedListFilters?: PullRequestListFilters[];
  } = {},
): PullRequestServiceLike {
  const store = opts.store ?? new Map<string, PullRequest>();

  return {
    async listCiResults() {
      return [];
    },
    async list(
      principal: Principal,
      filters?: PullRequestListFilters,
    ): Promise<PullRequestListResult> {
      opts.capturedListFilters?.push(filters ?? {});
      let prs = Array.from(store.values());
      if (opts.listResult !== undefined) prs = opts.listResult;
      if (filters?.reviewState)
        prs = prs.filter((p) => p.reviewState === filters.reviewState);
      // Mirrors pull-request-service.ts's list()/buildRepoOrgWhere semantics:
      // repo array is OR-membership, org array is OR-prefix-match, and repo +
      // org together combine via AND.
      if (filters?.repo !== undefined) {
        const repos = Array.isArray(filters.repo)
          ? filters.repo
          : [filters.repo];
        prs = prs.filter((p) => repos.includes(p.repo));
      }
      if (filters?.org !== undefined) {
        const orgs = Array.isArray(filters.org) ? filters.org : [filters.org];
        prs = prs.filter((p) =>
          orgs.some((org) => p.repo.startsWith(`${org}/`)),
        );
      }
      if (principal.repos)
        prs = prs.filter((p) => principal.repos?.includes(p.repo));
      if (filters?.reposNarrowing)
        prs = prs.filter((p) => filters.reposNarrowing?.includes(p.repo));
      if (principal.accountId !== null)
        prs = prs.filter((p) => p.accountId === principal.accountId);
      if (filters?.staged !== undefined)
        prs = prs.filter((p) => p.staged === filters.staged);
      return {
        prs,
        total: prs.length,
        limit: filters?.limit ?? 50,
      };
    },

    async get(principal: Principal, id: string): Promise<PullRequest | null> {
      const row =
        "getResult" in opts
          ? (opts.getResult ?? null)
          : (store.get(id) ?? null);
      if (row) assertCanAccessPullRequest(principal, row);
      return row;
    },

    async update(
      principal: Principal,
      id: string,
      data: Partial<PullRequest>,
    ): Promise<PullRequest> {
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, existing);
      const updated = {
        ...existing,
        ...data,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async claim(
      principal: Principal,
      input: ClaimInput,
      resolveAccountId: () => string,
    ): Promise<{ status: 200 | 201; record: PullRequest }> {
      const {
        repo,
        prNumber,
        commitSha,
        claimedBy,
        phase,
        prCreatedAt,
        authorLogin,
        headRef,
        title,
        authorIsBot,
        hasAutomatedLabel,
        hasShipwrightLabel,
      } = resolveClaimInput(principal, input, resolveAccountId);
      opts.claimCalls?.push({
        repo,
        prNumber,
        commitSha,
        claimedBy,
        phase,
        prCreatedAt,
        authorLogin,
        headRef,
        title,
        authorIsBot,
        hasAutomatedLabel,
        hasShipwrightLabel,
      });
      if (opts.claimResult !== undefined) {
        if (opts.claimResult instanceof Error) throw opts.claimResult;
        return opts.claimResult;
      }
      // Simple fake: create new
      const record = makePr({
        id: `pr-${repo}-${prNumber}`,
        repo,
        prNumber,
        commitSha,
        claimedBy,
        phase: phase ?? "review",
        reviewState: "in_progress",
        claimedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        prCreatedAt: prCreatedAt ?? null,
        authorLogin: authorLogin ?? null,
        headRef: headRef ?? null,
        title: title ?? null,
      });
      store.set(record.id, record);
      return { status: 201, record };
    },

    async heartbeat(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id) ?? makePr({ id });
      const updated = {
        ...existing,
        heartbeatAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async complete(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        reviewCycles: (existing.reviewCycles ?? 0) + 1,
        reviewState: "posted" as const,
        reviewedAt: new Date().toISOString(),
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async patch(
      principal: Principal,
      id: string,
      _commitSha?: string,
      ciFailureSignature?: string,
    ): Promise<PullRequest> {
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      assertCanAccessPullRequest(principal, existing);
      const updated = {
        ...existing,
        patchCycles: existing.patchCycles + 1,
        patchedAt: new Date().toISOString(),
        reviewState: "pending" as const,
        updatedAt: new Date(),
        ...(ciFailureSignature !== undefined
          ? {
              lastCiFailureSignature: ciFailureSignature,
              consecutiveCiFailureCount:
                ciFailureSignature === existing.lastCiFailureSignature
                  ? (existing.consecutiveCiFailureCount ?? 0) + 1
                  : 1,
            }
          : {}),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async release(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        reviewState: "pending" as const,
        claimedBy: null,
        claimedAt: null,
        heartbeatAt: null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async recordSkip(
      principal: Principal,
      id: string,
      reason?: string,
    ): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      const updated = {
        ...existing,
        skipCount: (existing.skipCount ?? 0) + 1,
        lastSkippedAt: new Date().toISOString(),
        lastSkipReason: reason ?? null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async unblock(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      if (!existing.blocked) {
        throw new ConflictError("pr is not currently blocked");
      }
      const updated = {
        ...existing,
        blocked: false,
        blockedReason: null,
        blockedHeadSha: null,
        skipCount: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        consecutiveCiFailureCount: 0,
        lastCiFailureSignature: null,
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async resetSkip(principal: Principal, id: string): Promise<PullRequest> {
      const scopedRow = store.get(id);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      const existing = store.get(id);
      if (!existing) throw new NotFoundError("pr not found");
      // Mirrors PullRequestService.resetSkip's block-clearing rule.
      const clearsBlock =
        existing.blocked &&
        (existing.blockedReason?.includes("consecutive skips") ||
          existing.blockedReason?.startsWith(
            "patch dispatch made no progress",
          ));
      const updated = {
        ...existing,
        skipCount: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        ...(clearsBlock ? { blocked: false, blockedReason: null } : {}),
        updatedAt: new Date(),
      } as PullRequest;
      store.set(id, updated);
      return updated;
    },

    async claimNext(
      principal: Principal,
      input: ClaimNextInput,
      accountScope: string | null,
    ): Promise<{
      pr: PullRequest;
      phase: "review" | "patch" | "merge";
    } | null> {
      resolveClaimNextInput(principal, input, accountScope);
      if ("claimNextResult" in opts) return opts.claimNextResult ?? null;
      return null;
    },

    async appendFinding(
      principal: Principal,
      prId: string,
      data: {
        ref: string;
        disposition: "resolved" | "superseded" | "rejected";
        source: "review" | "patch";
        evidence: string;
        at?: string;
        agentId?: string;
      },
    ): Promise<PrFinding> {
      const scopedRow = store.get(prId);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      opts.appendFindingCalls?.push({ prId, ...data });
      if (opts.appendFindingResult !== undefined) {
        if (opts.appendFindingResult instanceof Error) {
          throw opts.appendFindingResult;
        }
        return opts.appendFindingResult;
      }
      if (!store.has(prId)) throw new NotFoundError("pr not found");
      return makeFinding({
        id: `finding-${prId}-${Date.now()}`,
        prRecordId: prId,
        ref: data.ref,
        disposition: data.disposition,
        source: data.source,
        evidence: data.evidence,
        at: data.at ?? new Date().toISOString(),
        agentId: data.agentId ?? null,
      });
    },

    async recordGate() {
      throw new Error("not implemented");
    },
    async recordClosingMessage() {
      throw new Error("not implemented");
    },
    async getEvents(
      principal: Principal,
      prId: string,
      eventsOpts?: { limit?: number },
    ): Promise<GetEventsResult> {
      const scopedRow = store.get(prId);
      if (scopedRow) assertCanAccessPullRequest(principal, scopedRow);
      opts.getEventsCalls?.push({ prId, opts: eventsOpts });
      if (opts.eventsResult !== undefined) {
        if (opts.eventsResult instanceof Error) throw opts.eventsResult;
        return opts.eventsResult;
      }
      if (!store.has(prId)) throw new NotFoundError("pr not found");
      return { events: [], total: 0 };
    },

    async lookupBlockedPrNumbers(): Promise<Set<number>> {
      return new Set();
    },

    // ─── Origin metrics (POM-1.1) — store-backed so smoke tests can assert
    // real upsert/first-write-wins/cursor behavior through the HTTP layer. ───

    async stampOrigin(repo, prNumber, data) {
      const existing = Array.from(store.values()).find(
        (pr) => pr.repo === repo && pr.prNumber === prNumber,
      );
      const resolvedOrigin =
        data.origin !== undefined && (!existing || existing.origin === null)
          ? data.origin
          : undefined;
      if (existing) {
        const updated: PullRequest = {
          ...existing,
          ...(data.authorLogin !== undefined
            ? { authorLogin: data.authorLogin }
            : {}),
          ...(data.headRef !== undefined ? { headRef: data.headRef } : {}),
          ...(data.title !== undefined ? { title: data.title } : {}),
          ...(resolvedOrigin !== undefined ? { origin: resolvedOrigin } : {}),
        };
        store.set(existing.id, updated);
        return updated;
      }
      const created = makePr({
        id: `pr-stamp-${store.size + 1}`,
        repo,
        prNumber,
        authorLogin: data.authorLogin ?? null,
        headRef: data.headRef ?? null,
        title: data.title ?? null,
        origin: resolvedOrigin ?? null,
      });
      store.set(created.id, created);
      return created;
    },

    async census(principal, entries) {
      assertCanCensus(principal, entries);
      const results: PullRequest[] = [];
      for (const entry of entries) {
        const existing = Array.from(store.values()).find(
          (pr) => pr.repo === entry.repo && pr.prNumber === entry.prNumber,
        );
        const resolvedOrigin =
          entry.origin !== undefined && (!existing || existing.origin === null)
            ? entry.origin
            : undefined;
        if (existing) {
          const updated: PullRequest = {
            ...existing,
            ...(entry.authorLogin !== undefined
              ? { authorLogin: entry.authorLogin }
              : {}),
            ...(entry.headRef !== undefined ? { headRef: entry.headRef } : {}),
            ...(entry.title !== undefined ? { title: entry.title } : {}),
            ...(entry.state !== undefined ? { state: entry.state } : {}),
            ...(entry.mergedAt !== undefined
              ? { mergedAt: entry.mergedAt }
              : {}),
            ...(entry.prCreatedAt !== undefined
              ? { prCreatedAt: entry.prCreatedAt }
              : {}),
            ...(resolvedOrigin !== undefined ? { origin: resolvedOrigin } : {}),
          };
          store.set(existing.id, updated);
          results.push(updated);
        } else {
          const created = makePr({
            id: `pr-census-${store.size + 1}`,
            repo: entry.repo,
            prNumber: entry.prNumber,
            authorLogin: entry.authorLogin ?? null,
            headRef: entry.headRef ?? null,
            title: entry.title ?? null,
            origin: resolvedOrigin ?? null,
            state: entry.state ?? "open",
            mergedAt: entry.mergedAt ?? null,
            prCreatedAt: entry.prCreatedAt ?? null,
          });
          store.set(created.id, created);
          results.push(created);
        }
      }
      return results;
    },

    async getCensusCursor(principal, repo) {
      assertCanReadCensusCursor(principal, repo);
      const candidates = Array.from(store.values()).filter(
        (pr) => pr.repo === repo && pr.origin !== null && pr.mergedAt !== null,
      );
      if (candidates.length === 0) return null;
      return candidates
        .map((pr) => pr.mergedAt as string)
        .sort()
        .at(-1) as string;
    },
  };
}

/** Minimal TaskServiceLike fake for app construction. */
function fakeTaskService(): TaskServiceLike {
  return {
    async markMergedByPr() {
      return { updated: [], unchanged: [], skipped: [] };
    },
    async list() {
      return { tasks: [], total: 0, limit: 50 };
    },
    async listReady() {
      return [];
    },
    async listBlocked() {
      return [];
    },
    async get() {
      throw new NotFoundError("task not found");
    },
    async create(principal: Principal, data) {
      data = scopeOne(principal, data);
      return data as never;
    },
    async update(_principal, _id, data) {
      return data as never;
    },
    async remove() {
      return;
    },
    async claim(_principal, _id, _claimedBy) {
      return {} as never;
    },
    async heartbeat(_principal, _id) {
      return {} as never;
    },
    async complete(_principal, _id) {
      return {} as never;
    },
    async fail(_principal, _id) {
      return {} as never;
    },
    async release(_principal, _id) {
      return {} as never;
    },
    async recordSkip(_id) {
      return {} as never;
    },
    async resetSkip(_id) {
      return {} as never;
    },
    async unblock(_id) {
      return {} as never;
    },
    async bulk() {
      return { inserted: 0, updated: 0, skipped: [] };
    },
    async distinct() {
      return { sessions: [], repos: [], orgs: [] };
    },
    async recordGate() {
      throw new Error("not implemented");
    },
    async recordClosingMessage() {
      throw new Error("not implemented");
    },
    async getEvents() {
      return { events: [], total: 0 };
    },
  };
}

function makeApp(
  deps: {
    prService?: PullRequestServiceLike;
    tokenService?: TokenServiceLike;
    scopeResolver?: ScopeResolver;
  } = {},
) {
  return createTaskStoreApp({
    taskService: fakeTaskService(),
    tokenService: deps.tokenService ?? fakeAdminTokenService(),
    pullRequestService: deps.prService ?? fakePrService(),
    sessionService: fakeSessionService(),
    scopeResolver: deps.scopeResolver,
    // account-consistency-7.1: resolver-less agent tokens need a configured
    // account (nothing defaults); admin writes pass ?accountId=.
    standaloneAccountId: DEFAULT_ACCOUNT_ID,
  });
}

function adminAuth(): Record<string, string> {
  return { Authorization: `Bearer ${VALID_TOKEN}` };
}

function agentAuth(): Record<string, string> {
  return { Authorization: `Bearer ${AGENT_TOKEN}` };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("/prs routes (smoke)", () => {
  // ─── POST /prs/claim ──────────────────────────────────────────────────────

  it("POST /prs/claim creates new record (201) when no record exists", async () => {
    const app = makeApp();
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as PullRequest;
    expect(body.repo).toBe(ADMIN_REPO);
    expect(body.prNumber).toBe(42);
    expect(body.reviewState).toBe("in_progress");
  });

  it("POST /prs/claim returns 409 when same commitSha and reviewState !== pending", async () => {
    const app = makeApp({
      prService: fakePrService({
        claimResult: new ConflictError("already claimed with same commitSha"),
      }),
    });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(409);
  });

  it("POST /prs/claim returns 200 and resets when commitSha differs (new review cycle)", async () => {
    const updatedPr = makePr({
      commitSha: "new-sha",
      reviewState: "in_progress",
      claimedBy: "agent-1",
    });
    const app = makeApp({
      prService: fakePrService({
        claimResult: { status: 200, record: updatedPr },
      }),
    });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "new-sha",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.commitSha).toBe("new-sha");
  });

  it("POST /prs/claim returns 400 when repo is missing", async () => {
    const app = makeApp();
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /prs/claim returns 400 when repo is not in org/repo format", async () => {
    const app = makeApp();
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: "not-org-repo",
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(400);
  });

  // ─── Agent token scope rejection ──────────────────────────────────────────

  it("POST /prs/claim returns 400 for agent token when repo is out of scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
    });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: "other-org/other-repo",
        prNumber: 1,
        commitSha: "abc",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(400);
  });

  describe("no-access (empty) account scope", () => {
    const failingResolver: ScopeResolver = async () => {
      throw new Error("account lookup down");
    };
    const cases: [string, string, string][] = [
      ["POST", "/prs/claim-next", "{}"],
      ["POST", "/prs/census", "[]"],
      ["GET", "/prs/census/cursor?repo=org/repo", ""],
    ];
    for (const [method, path, body] of cases) {
      it(`${method} ${path} returns 403 for a degraded agent`, async () => {
        const app = makeApp({
          tokenService: fakeAgentTokenService(),
          scopeResolver: failingResolver,
        });
        const res = await app.request(path, {
          method,
          headers: { ...agentAuth(), "content-type": "application/json" },
          ...(method === "POST" ? { body } : {}),
        });
        expect(res.status).toBe(403);
      });
    }
  });

  it("POST /prs/claim succeeds for agent token when repo is in scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
    });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: SCOPED_REPO,
        prNumber: 1,
        commitSha: "abc",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
  });

  it('POST /prs/claim forwards phase:"patch" from the request body to service.claim()', async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        phase: "patch",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.phase).toBe("patch");
  });

  it('POST /prs/claim accepts and forwards phase:"merge" to service.claim() (MPD-1.1)', async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        phase: "merge",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.phase).toBe("merge");
    const body = (await res.json()) as PullRequest;
    expect(body.phase).toBe("merge");
  });

  it("POST /prs/claim rejects an unknown phase value with 400", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        phase: "bogus",
      }),
    });
    expect(res.status).toBe(400);
    expect(claimCalls).toHaveLength(0);
  });

  it("POST /prs/claim rejects the dropped phase=deploy with 400 (MPD-3.5)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        phase: "deploy",
      }),
    });
    expect(res.status).toBe(400);
    expect(claimCalls).toHaveLength(0);
  });

  it("POST /prs/claim without a phase field leaves phase undefined (service default applies)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.phase).toBeUndefined();
  });

  it("POST /prs/claim forwards prCreatedAt from the request body to service.claim() and returns it in the response", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        prCreatedAt: "2026-01-01T00:00:00.000Z",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.prCreatedAt).toBe("2026-01-01T00:00:00.000Z");
    const body = (await res.json()) as PullRequest;
    expect(body.prCreatedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("POST /prs/claim without prCreatedAt leaves it undefined (not persisted)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.prCreatedAt).toBeUndefined();
  });

  it("POST /prs/claim forwards authorLogin/headRef/title from the request body to service.claim() (POM-1.2)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        authorLogin: "octocat",
        headRef: "feat/some-branch",
        title: "Add the origin metrics dimension",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.authorLogin).toBe("octocat");
    expect(claimCalls[0]?.headRef).toBe("feat/some-branch");
    expect(claimCalls[0]?.title).toBe("Add the origin metrics dimension");
    const body = (await res.json()) as PullRequest;
    expect(body.authorLogin).toBe("octocat");
    expect(body.headRef).toBe("feat/some-branch");
    expect(body.title).toBe("Add the origin metrics dimension");
  });

  it("POST /prs/claim forwards authorIsBot/hasAutomatedLabel/hasShipwrightLabel from the request body to service.claim() (POF-1.1)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        authorLogin: "app/renovate",
        authorIsBot: true,
        hasAutomatedLabel: false,
        hasShipwrightLabel: false,
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.authorIsBot).toBe(true);
    expect(claimCalls[0]?.hasAutomatedLabel).toBe(false);
    expect(claimCalls[0]?.hasShipwrightLabel).toBe(false);
  });

  it("POST /prs/claim omits authorIsBot/hasAutomatedLabel/hasShipwrightLabel when not supplied (leaves them undefined, not coerced to false)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.authorIsBot).toBeUndefined();
    expect(claimCalls[0]?.hasAutomatedLabel).toBeUndefined();
    expect(claimCalls[0]?.hasShipwrightLabel).toBeUndefined();
  });

  it("POST /prs/claim passes an explicit null authorLogin/headRef/title through as null (not undefined)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
        authorLogin: null,
        headRef: null,
        title: null,
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.authorLogin).toBeNull();
    expect(claimCalls[0]?.headRef).toBeNull();
    expect(claimCalls[0]?.title).toBeNull();
  });

  it("POST /prs/claim without authorLogin/headRef/title leaves them undefined (not persisted)", async () => {
    const claimCalls: CapturedClaimCall[] = [];
    const app = makeApp({ prService: fakePrService({ claimCalls }) });
    const res = await app.request("/prs/claim?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        repo: ADMIN_REPO,
        prNumber: 42,
        commitSha: "abc123",
        claimedBy: "agent-1",
      }),
    });
    expect(res.status).toBe(201);
    expect(claimCalls).toHaveLength(1);
    expect(claimCalls[0]?.authorLogin).toBeUndefined();
    expect(claimCalls[0]?.headRef).toBeUndefined();
    expect(claimCalls[0]?.title).toBeUndefined();
  });

  // ─── POST /prs/:id/complete ───────────────────────────────────────────────

  it("POST /prs/:id/complete sets reviewState=posted and reviewedAt", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewState: "in_progress" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/complete", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewState).toBe("posted");
    expect(body.reviewedAt).toBeTruthy();
  });

  it("POST /prs/:id/complete returns 404 when pr not found", async () => {
    const app = makeApp({
      prService: fakePrService({ store: new Map() }),
    });
    const res = await app.request("/prs/missing/complete", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(404);
  });

  // ─── POST /prs/:id/patch ──────────────────────────────────────────────────

  it("POST /prs/:id/patch increments patchCycles and sets reviewState=pending", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({ id: "pr-1", patchCycles: 2, reviewState: "posted" }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/patch", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.patchCycles).toBe(3);
    expect(body.reviewState).toBe("pending");
    expect(body.patchedAt).toBeTruthy();
  });

  it("POST /prs/:id/patch accepts an optional ciFailureSignature body field and the response includes lastCiFailureSignature/consecutiveCiFailureCount", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        patchCycles: 1,
        reviewState: "posted",
        lastCiFailureSignature: "some-signature",
        consecutiveCiFailureCount: 1,
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/patch", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ ciFailureSignature: "some-signature" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.lastCiFailureSignature).toBe("some-signature");
    expect(body.consecutiveCiFailureCount).toBe(2);
  });

  it("POST /prs/:id/patch without ciFailureSignature leaves the CI-streak fields absent from the response's changed fields (untouched)", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        patchCycles: 1,
        reviewState: "posted",
        lastCiFailureSignature: "pre-existing-signature",
        consecutiveCiFailureCount: 2,
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/patch", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.lastCiFailureSignature).toBe("pre-existing-signature");
    expect(body.consecutiveCiFailureCount).toBe(2);
  });

  // ─── POST /prs/:id/heartbeat ──────────────────────────────────────────────

  it("POST /prs/:id/heartbeat returns 200 and updates heartbeatAt", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewState: "in_progress" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/heartbeat", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.heartbeatAt).toBeTruthy();
  });

  // ─── POST /prs/:id/release ────────────────────────────────────────────────

  it("POST /prs/:id/release clears claim fields and sets reviewState=pending", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        reviewState: "in_progress",
        claimedBy: "agent-1",
        claimedAt: "2024-01-01T00:00:00.000Z",
        heartbeatAt: "2024-01-01T00:00:00.000Z",
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/release", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewState).toBe("pending");
    expect(body.claimedBy).toBeNull();
    expect(body.claimedAt).toBeNull();
    expect(body.heartbeatAt).toBeNull();
  });

  // ─── GET /prs (list filters) ──────────────────────────────────────────────

  it("GET /prs?taskId=X ignores the removed filter rather than 400ing (PTL-3.1)", async () => {
    // The stored PullRequest.taskId column and its ?taskId= list filter are
    // gone; a stale caller that still sends the param must get the same
    // unfiltered 200 it would get without it, not a validation error.
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", prNumber: 1 }));
    store.set("pr-2", makePr({ id: "pr-2", prNumber: 2 }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?taskId=task-42", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.id)).toEqual(["pr-1", "pr-2"]);
  });

  it("GET /prs?offset=N is ignored and returns the first page, not a 400 (TPG-3.1)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", prNumber: 1 }));
    store.set("pr-2", makePr({ id: "pr-2", prNumber: 2 }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?offset=1", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.id)).toEqual(["pr-1", "pr-2"]);
    expect(body).not.toHaveProperty("offset");
  });

  it("GET /prs?repo=... (single) returns records matching that repo only", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: "org-a/a" }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "org-a/b" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?repo=org-a%2Fa", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs).toHaveLength(1);
    expect(body.prs[0].repo).toBe("org-a/a");
  });

  it("GET /prs?repo=org/a&repo=org/b returns PRs matching either repo", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: "org/a" }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "org/b" }));
    store.set("pr-3", makePr({ id: "pr-3", repo: "org/c" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?repo=org%2Fa&repo=org%2Fb", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.repo).sort()).toEqual(["org/a", "org/b"]);
  });

  it("GET /prs?org=app-vitals returns PRs whose repo starts with app-vitals/", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: "app-vitals/shipwright" }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "app-vitals/metrics" }));
    store.set("pr-3", makePr({ id: "pr-3", repo: "acme-inc/backend-api" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?org=app-vitals", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.repo).sort()).toEqual([
      "app-vitals/metrics",
      "app-vitals/shipwright",
    ]);
  });

  it("GET /prs?org=org-a&org=org-b returns PRs matching either org prefix", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: "org-a/x" }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "org-b/y" }));
    store.set("pr-3", makePr({ id: "pr-3", repo: "org-c/z" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?org=org-a&org=org-b", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.repo).sort()).toEqual(["org-a/x", "org-b/y"]);
  });

  it("GET /prs with an agent token only returns PRs in the token's repos", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: ADMIN_REPO }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "other-org/secret" }));
    const app = makeApp({
      prService: fakePrService({ store }),
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([ADMIN_REPO]),
    });

    const res = await app.request("/prs", { headers: agentAuth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.id)).toEqual(["pr-1"]);
  });

  it("GET /prs?repo=<out-of-scope> with an agent token returns an empty list", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-2", makePr({ id: "pr-2", repo: "other-org/secret" }));
    const app = makeApp({
      prService: fakePrService({ store }),
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([ADMIN_REPO]),
    });

    for (const q of ["repo=other-org/secret", "org=other-org"]) {
      const res = await app.request(`/prs?${q}`, { headers: agentAuth() });
      expect(res.status).toBe(200);
      const body = (await res.json()) as PullRequestListResult;
      expect(body.prs).toEqual([]);
      expect(body.total).toBe(0);
    }
  });

  it("GET /prs?repos= with an admin token narrows list and total; empty returns none (ACM-7.6)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: ADMIN_REPO }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "other-org/secret" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const narrowed = (await (
      await app.request(`/prs?repos=${encodeURIComponent(ADMIN_REPO)}`, {
        headers: adminAuth(),
      })
    ).json()) as PullRequestListResult;
    expect(narrowed.prs.map((p) => p.id)).toEqual(["pr-1"]);

    const empty = (await (
      await app.request("/prs?repos=", { headers: adminAuth() })
    ).json()) as PullRequestListResult;
    expect(empty.prs).toEqual([]);

    const absent = (await (
      await app.request("/prs", { headers: adminAuth() })
    ).json()) as PullRequestListResult;
    expect(absent.prs.map((p) => p.id)).toEqual(["pr-1", "pr-2"]);
  });

  it("GET /prs?repos= cannot widen an agent token's scope (ACM-7.6)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: ADMIN_REPO }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "other-org/secret" }));
    const app = makeApp({
      prService: fakePrService({ store }),
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([ADMIN_REPO]),
    });
    const res = await app.request(
      `/prs?repos=${encodeURIComponent(`${ADMIN_REPO},other-org/secret`)}`,
      { headers: agentAuth() },
    );
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.id)).toEqual(["pr-1"]);
  });

  it("GET /prs with an agent token whose scope is [] returns nothing; admin sees all", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: ADMIN_REPO }));
    store.set("pr-2", makePr({ id: "pr-2", repo: "other-org/secret" }));
    const prService = fakePrService({ store });

    const scoped = makeApp({
      prService,
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([]),
    });
    const res = await scoped.request("/prs", { headers: agentAuth() });
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs).toEqual([]);
    expect(body.total).toBe(0);

    const admin = makeApp({ prService });
    const adminRes = await admin.request("/prs", { headers: adminAuth() });
    const adminBody = (await adminRes.json()) as PullRequestListResult;
    expect(adminBody.prs.map((p) => p.id)).toEqual(["pr-1", "pr-2"]);
  });

  it("GET /prs without repo/org leaves both filters undefined (not empty arrays)", async () => {
    let capturedFilters: PullRequestListFilters | undefined;
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const baseFake = fakePrService({ store });
    const prServiceWithCapture: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        capturedFilters = filters;
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs", { headers: adminAuth() });
    expect(res.status).toBe(200);
    expect(capturedFilters?.repo).toBeUndefined();
    expect(capturedFilters?.org).toBeUndefined();
  });

  it("GET /prs?reviewState=posted returns filtered set", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewState: "posted" }));
    store.set("pr-2", makePr({ id: "pr-2", reviewState: "pending" }));
    store.set("pr-3", makePr({ id: "pr-3", reviewState: "posted" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?reviewState=posted", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs).toHaveLength(2);
    expect(body.prs.every((p: PullRequest) => p.reviewState === "posted")).toBe(
      true,
    );
  });

  it("GET /prs?staged=true returns staged records only", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", staged: true }));
    store.set("pr-2", makePr({ id: "pr-2", staged: false }));
    store.set("pr-3", makePr({ id: "pr-3", staged: true }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?staged=true", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs).toHaveLength(2);
    expect(body.prs.every((p: PullRequest) => p.staged === true)).toBe(true);
  });

  it("GET /prs?ready=true wires the ready filter through to the service", async () => {
    let capturedFilters: PullRequestListFilters | undefined;
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", claimedBy: null }));
    const baseFake = fakePrService({ store });
    const prServiceWithCapture: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        capturedFilters = filters;
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs?ready=true", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    expect(capturedFilters?.ready).toBe(true);
  });

  it("GET /prs without ready leaves the ready filter undefined", async () => {
    let capturedFilters: PullRequestListFilters | undefined;
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const baseFake = fakePrService({ store });
    const prServiceWithCapture: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        capturedFilters = filters;
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs", { headers: adminAuth() });
    expect(res.status).toBe(200);
    expect(capturedFilters?.ready).toBeUndefined();
  });

  it("GET /prs?sort=desc wires the sort filter through to the service", async () => {
    let capturedFilters: PullRequestListFilters | undefined;
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const baseFake = fakePrService({ store });
    const prServiceWithCapture: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        capturedFilters = filters;
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs?sort=desc", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    expect(capturedFilters?.sort).toBe("desc");
  });

  it("GET /prs without sort leaves the sort filter undefined (default asc)", async () => {
    let capturedFilters: PullRequestListFilters | undefined;
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const baseFake = fakePrService({ store });
    const prServiceWithCapture: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        capturedFilters = filters;
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs", { headers: adminAuth() });
    expect(res.status).toBe(200);
    expect(capturedFilters?.sort).toBeUndefined();
  });

  it("GET /prs?updatedSince=not-a-date surfaces the service's BadRequestError as a 400 (not a 500)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const baseFake = fakePrService({ store });
    // Mirrors PullRequestService.list()'s real validation: an unparseable
    // updatedSince throws BadRequestError rather than handing Prisma an
    // Invalid Date.
    const prServiceWithValidation: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        if (
          filters?.updatedSince &&
          Number.isNaN(Date.parse(filters.updatedSince))
        ) {
          throw new BadRequestError(
            `updatedSince '${filters.updatedSince}' is not a valid ISO timestamp`,
          );
        }
        return baseFake.list(principal, filters);
      },
    };
    const app = makeApp({ prService: prServiceWithValidation });

    const res = await app.request("/prs?updatedSince=not-a-date", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(400);
  });

  it("GET /prs?sort=desc round-trips descending order through the route", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        prNumber: 1,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    );
    store.set(
      "pr-2",
      makePr({
        id: "pr-2",
        prNumber: 2,
        createdAt: new Date("2026-01-03T00:00:00.000Z"),
      }),
    );
    store.set(
      "pr-3",
      makePr({
        id: "pr-3",
        prNumber: 3,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
      }),
    );
    // fakePrService's list() doesn't itself sort — apply the route's sort
    // filter here to model what the real Prisma-backed service does, so this
    // test exercises the query-param → filter → response round trip.
    const baseFake = fakePrService({ store });
    const prServiceWithSort: PullRequestServiceLike = {
      ...baseFake,
      async list(
        principal: Principal,
        filters?: PullRequestListFilters,
      ): Promise<PullRequestListResult> {
        const result = await baseFake.list(principal, filters);
        const sorted = [...result.prs].sort((a, b) => {
          const diff = a.createdAt.getTime() - b.createdAt.getTime();
          return filters?.sort === "desc" ? -diff : diff;
        });
        return { ...result, prs: sorted };
      },
    };
    const app = makeApp({ prService: prServiceWithSort });

    const res = await app.request("/prs?sort=desc", { headers: adminAuth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs.map((p) => p.prNumber)).toEqual([2, 3, 1]);
  });

  it("GET /prs?staged=false returns unstaged records only", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", staged: true }));
    store.set("pr-2", makePr({ id: "pr-2", staged: false }));
    store.set("pr-3", makePr({ id: "pr-3", staged: false }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs?staged=false", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequestListResult;
    expect(body.prs).toHaveLength(2);
    expect(body.prs.every((p: PullRequest) => p.staged === false)).toBe(true);
  });

  // ─── GET /prs/:id ─────────────────────────────────────────────────────────

  it("GET /prs/:id returns 200 with the record", async () => {
    const app = makeApp({
      prService: fakePrService({ getResult: makePr({ id: "pr-1" }) }),
    });
    const res = await app.request("/prs/pr-1", { headers: adminAuth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.id).toBe("pr-1");
  });

  it("GET /prs/:id returns 404 when missing", async () => {
    const app = makeApp({
      prService: fakePrService({ getResult: null }),
    });
    const res = await app.request("/prs/missing", { headers: adminAuth() });
    expect(res.status).toBe(404);
  });

  // ─── PATCH /prs/:id ───────────────────────────────────────────────────────

  it("PATCH /prs/:id updates fields and returns 200", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ staged: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.staged).toBe(true);
  });

  it("PATCH /prs/:id updates state field", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", state: "open" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ state: "merged" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.state).toBe("merged");
  });

  it("PATCH /prs/:id updates mergedAt field", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const mergedAtTime = "2024-01-15T10:30:00Z";
    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ mergedAt: mergedAtTime }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.mergedAt).toBe(mergedAtTime);
  });

  it("PATCH /prs/:id updates reviewState field", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewState: "pending" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ reviewState: "approved" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewState).toBe("approved");
  });

  it("PATCH /prs/:id can update state, mergedAt, and reviewState together", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const mergedAtTime = "2024-01-15T10:30:00Z";
    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        state: "merged",
        mergedAt: mergedAtTime,
        reviewState: "approved",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.state).toBe("merged");
    expect(body.mergedAt).toBe(mergedAtTime);
    expect(body.reviewState).toBe("approved");
  });

  // ─── Auth ─────────────────────────────────────────────────────────────────

  it("GET /prs returns 401 without auth", async () => {
    const app = makeApp();
    const res = await app.request("/prs");
    expect(res.status).toBe(401);
  });

  it("PATCH /prs/:id with reviewState=approved updates reviewState", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewState: "in_progress" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ reviewState: "approved" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewState).toBe("approved");
  });

  it("PATCH /prs/:id updates phase and readyFor*At fields", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", phase: null }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const readyAt = "2026-07-01T00:00:00.000Z";
    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        phase: "review",
        readyForReviewAt: readyAt,
        readyForPatchAt: readyAt,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.phase).toBe("review");
    expect(body.readyForReviewAt).toBe(readyAt);
    expect(body.readyForPatchAt).toBe(readyAt);
  });

  it("PATCH /prs/:id rejects the dropped phase=deploy with 400 (MPD-3.5)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", phase: null }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ phase: "deploy" }),
    });
    expect(res.status).toBe(400);
    expect(store.get("pr-1")?.phase).toBeNull();
  });

  it("PATCH /prs/:id accepts phase=merge and readyForMergeAt (MPD-1.1)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", phase: null }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const readyAt = "2026-07-02T00:00:00.000Z";
    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ phase: "merge", readyForMergeAt: readyAt }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.phase).toBe("merge");
    expect(body.readyForMergeAt).toBe(readyAt);
  });

  it("PATCH /prs/:id updates blocked and blockedReason", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", blocked: false }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        blocked: true,
        blockedReason: "no linked task",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.blocked).toBe(true);
    expect(body.blockedReason).toBe("no linked task");
  });

  it("PATCH /prs/:id sets, preserves, and clears blockedHeadSha", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", blockedHeadSha: null }));
    const app = makeApp({ prService: fakePrService({ store }) });
    const patch = (body: unknown) =>
      app.request("/prs/pr-1", {
        method: "PATCH",
        headers: { ...adminAuth(), "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    let res = await patch({ blockedHeadSha: "abc123" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as PullRequest).blockedHeadSha).toBe("abc123");

    res = await patch({ blockedReason: "escalated" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as PullRequest).blockedHeadSha).toBe("abc123");

    res = await patch({ blockedHeadSha: null });
    expect(res.status).toBe(200);
    expect(((await res.json()) as PullRequest).blockedHeadSha).toBeNull();

    res = await patch({ blockedHeadSha: 123 });
    expect(res.status).toBe(400);
  });

  it("PATCH /prs/:id can set and read back reviewedCommitSha", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", reviewedCommitSha: null }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ reviewedCommitSha: "abc123def456" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewedCommitSha).toBe("abc123def456");
  });

  it("PATCH /prs/:id returns 404 for agent token with out-of-scope repo", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", repo: "other-org/other-repo" }));
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
      prService: fakePrService({ store }),
    });

    const res = await app.request("/prs/pr-1", {
      method: "PATCH",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ staged: true }),
    });
    expect(res.status).toBe(404);
  });

  // ─── Shared :id scope guard (PRG-1.3) ─────────────────────────────────────

  const ID_ROUTES: Array<{
    name: string;
    method: string;
    path: string;
    body?: unknown;
  }> = [
    { name: "GET /:id", method: "GET", path: "/prs/pr-1" },
    { name: "GET /:id/events", method: "GET", path: "/prs/pr-1/events" },
    {
      name: "PATCH /:id",
      method: "PATCH",
      path: "/prs/pr-1",
      body: { staged: true },
    },
    { name: "heartbeat", method: "POST", path: "/prs/pr-1/heartbeat" },
    { name: "complete", method: "POST", path: "/prs/pr-1/complete" },
    { name: "patch", method: "POST", path: "/prs/pr-1/patch", body: {} },
    { name: "release", method: "POST", path: "/prs/pr-1/release" },
    { name: "skip", method: "POST", path: "/prs/pr-1/skip" },
    { name: "skip-reset", method: "POST", path: "/prs/pr-1/skip/reset" },
    { name: "unblock", method: "POST", path: "/prs/pr-1/unblock" },
    {
      name: "findings",
      method: "POST",
      path: "/prs/pr-1/findings",
      body: {
        ref: "r",
        disposition: "rejected",
        source: "patch",
        evidence: "e",
      },
    },
  ];

  function idRouteRequest(
    app: ReturnType<typeof makeApp>,
    r: (typeof ID_ROUTES)[number],
    headers: Record<string, string>,
  ) {
    return app.request(r.path, {
      method: r.method,
      headers:
        r.body !== undefined
          ? { ...headers, "content-type": "application/json" }
          : headers,
      body: r.body !== undefined ? JSON.stringify(r.body) : undefined,
    });
  }

  for (const r of ID_ROUTES) {
    it(`${r.name}: out-of-scope agent token and repos [] get 404 with no write; in-scope and admin pass`, async () => {
      const mk = () =>
        new Map<string, PullRequest>([
          ["pr-1", makePr({ id: "pr-1", repo: SCOPED_REPO })],
        ]);
      const snapshot = (m: Map<string, PullRequest>) =>
        JSON.stringify(m.get("pr-1"));

      for (const scope of [["other-org/other-repo"], []]) {
        const store = mk();
        const before = snapshot(store);
        const app = makeApp({
          tokenService: fakeAgentTokenService(),
          scopeResolver: makeScopeResolver(scope),
          prService: fakePrService({ store }),
        });
        const res = await idRouteRequest(app, r, agentAuth());
        expect(res.status).toBe(404);
        expect(snapshot(store)).toBe(before);
      }

      const inScope = makeApp({
        tokenService: fakeAgentTokenService(),
        scopeResolver: makeScopeResolver([SCOPED_REPO]),
        prService: fakePrService({ store: mk() }),
      });
      expect((await idRouteRequest(inScope, r, agentAuth())).status).not.toBe(
        404,
      );

      const admin = makeApp({ prService: fakePrService({ store: mk() }) });
      expect((await idRouteRequest(admin, r, adminAuth())).status).not.toBe(
        404,
      );
    });
  }

  // SSP-6.6: a PR owned by another account is a 404 on every :id route, and
  // the same row stays reachable for its own account and for an admin token.
  for (const r of ID_ROUTES) {
    it(`${r.name}: another account's PR gets 404 with no write; own account and admin pass`, async () => {
      const mk = () =>
        new Map<string, PullRequest>([
          [
            "pr-1",
            makePr({ id: "pr-1", repo: SCOPED_REPO, accountId: "acct-b" }),
          ],
        ]);
      const store = mk();
      const before = JSON.stringify(store.get("pr-1"));
      const other = makeApp({
        tokenService: fakeAgentTokenService(),
        scopeResolver: makeScopeResolver([SCOPED_REPO]),
        prService: fakePrService({ store }),
      });
      expect((await idRouteRequest(other, r, agentAuth())).status).toBe(404);
      expect(JSON.stringify(store.get("pr-1"))).toBe(before);

      const own = makeApp({
        tokenService: fakeAgentTokenService(),
        scopeResolver: async () => ({
          repos: [SCOPED_REPO],
          accountId: "acct-b",
        }),
        prService: fakePrService({ store: mk() }),
      });
      expect((await idRouteRequest(own, r, agentAuth())).status).not.toBe(404);

      const admin = makeApp({ prService: fakePrService({ store: mk() }) });
      expect((await idRouteRequest(admin, r, adminAuth())).status).not.toBe(
        404,
      );
    });
  }

  // ─── reviewCycles ─────────────────────────────────────────────────────────

  it("POST /prs/:id/complete increments reviewCycles to 1 on first call", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({ id: "pr-1", reviewState: "in_progress", reviewCycles: 0 }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/complete", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewCycles).toBe(1);
    expect(body.reviewState).toBe("posted");
  });

  it("POST /prs/:id/complete increments reviewCycles to 2 on second call", async () => {
    const store = new Map<string, PullRequest>();
    // Start with reviewCycles=1 (already reviewed once)
    store.set(
      "pr-1",
      makePr({ id: "pr-1", reviewState: "in_progress", reviewCycles: 1 }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/complete", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.reviewCycles).toBe(2);
  });

  // ─── POST /prs/:id/skip, POST /prs/:id/skip/reset ────────────────────────

  it("POST /prs/:id/skip increments skipCount and sets lastSkippedAt", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({ id: "pr-1", skipCount: 0, lastSkippedAt: null }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/skip", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.skipCount).toBe(1);
    expect(body.lastSkippedAt).not.toBeNull();
  });

  it("POST /prs/:id/skip stores an optional {reason} as lastSkipReason", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", skipCount: 0 }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/skip", {
      method: "POST",
      headers: { ...adminAuth(), "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "no-progress" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.skipCount).toBe(1);
    expect(body.lastSkipReason).toBe("no-progress");
  });

  it("POST /prs/:id/skip/reset resets skipCount to 0", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        skipCount: 2,
        lastSkippedAt: new Date().toISOString(),
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/skip/reset", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.skipCount).toBe(0);
    expect(body.lastSkippedAt).toBeNull();
  });

  it("POST /prs/:id/skip/reset clears a patch no-progress escalation block but leaves a human block", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        skipCount: 0,
        blocked: true,
        blockedReason:
          "patch dispatch made no progress at abc1234 — still unsettled: ci",
      }),
    );
    store.set(
      "pr-2",
      makePr({
        id: "pr-2",
        skipCount: 0,
        blocked: true,
        blockedReason: "Waiting on a human decision",
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const cleared = await app.request("/prs/pr-1/skip/reset", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as PullRequest;
    expect(clearedBody.blocked).toBe(false);
    expect(clearedBody.blockedReason).toBeNull();

    const kept = await app.request("/prs/pr-2/skip/reset", {
      method: "POST",
      headers: adminAuth(),
    });
    const keptBody = (await kept.json()) as PullRequest;
    expect(keptBody.blocked).toBe(true);
  });

  it("POST /prs/:id/skip returns 404 when pr not found", async () => {
    const app = makeApp({
      prService: fakePrService({ store: new Map() }),
    });
    const res = await app.request("/prs/missing/skip", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(404);
  });

  it("POST /prs/:id/skip/reset returns 404 when pr not found", async () => {
    const app = makeApp({
      prService: fakePrService({ store: new Map() }),
    });
    const res = await app.request("/prs/missing/skip/reset", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(404);
  });

  it("POST /prs/:id/unblock resets the block, skip and CI-streak fields", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        blocked: true,
        blockedReason: "Auto-blocked after 3 consecutive patch cycles",
        blockedHeadSha: "abc1234",
        skipCount: 2,
        lastSkippedAt: new Date().toISOString(),
        consecutiveCiFailureCount: 3,
        lastCiFailureSignature: "sig-a",
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/unblock", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest;
    expect(body.blocked).toBe(false);
    expect(body.blockedReason).toBeNull();
    expect(body.skipCount).toBe(0);
    expect(body.consecutiveCiFailureCount).toBe(0);
    expect(body.lastCiFailureSignature).toBeNull();
  });

  it("POST /prs/:id/unblock returns 409 when the pr is not blocked", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1", blocked: false }));
    const app = makeApp({ prService: fakePrService({ store }) });
    const res = await app.request("/prs/pr-1/unblock", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(409);
  });

  it("POST /prs/:id/unblock returns 404 when pr not found", async () => {
    const app = makeApp({
      prService: fakePrService({ store: new Map() }),
    });
    const res = await app.request("/prs/missing/unblock", {
      method: "POST",
      headers: adminAuth(),
    });
    expect(res.status).toBe(404);
  });

  // ─── POST /prs/claim-next ─────────────────────────────────────────────────

  it("POST /prs/claim-next returns 200 + {pr, phase} when work found", async () => {
    const pr = makePr({ id: "pr-5", reviewState: "pending" });
    const app = makeApp({
      prService: fakePrService({
        claimNextResult: { pr, phase: "review" },
      }),
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "agent-1", maxConcurrent: 3 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { pr: PullRequest; phase: string };
    expect(body.pr.id).toBe("pr-5");
    expect(body.phase).toBe("review");
  });

  it("POST /prs/claim-next returns 204 when no work available", async () => {
    const app = makeApp({
      prService: fakePrService({ claimNextResult: null }),
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "agent-1", maxConcurrent: 3 }),
    });
    expect(res.status).toBe(204);
  });

  it("POST /prs/claim-next returns 204 at concurrency limit (null result)", async () => {
    const app = makeApp({
      prService: fakePrService({ claimNextResult: null }),
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "agent-1", maxConcurrent: 1 }),
    });
    expect(res.status).toBe(204);
  });

  it("POST /prs/claim-next pins agentId from agent token", async () => {
    let capturedAgentId: string | undefined;
    const pr = makePr({ id: "pr-6", reviewState: "pending" });

    const prServiceWithCapture: PullRequestServiceLike = {
      ...fakePrService({ claimNextResult: { pr, phase: "review" } }),
      async claimNext(principal, input, accountScope) {
        capturedAgentId = resolveClaimNextInput(
          principal,
          input,
          accountScope,
        ).agentId;
        return { pr, phase: "review" as const };
      },
    } as PullRequestServiceLike;

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
      prService: prServiceWithCapture,
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ maxConcurrent: 3 }),
    });
    expect(res.status).toBe(200);
    // Agent token must pin agentId to the token's agentId
    expect(capturedAgentId).toBe("agent-1");
  });

  it("POST /prs/claim-next with admin token uses agentId from body", async () => {
    let capturedAgentId: string | undefined;
    const pr = makePr({ id: "pr-7", reviewState: "pending" });

    const prServiceWithCapture: PullRequestServiceLike = {
      ...fakePrService({ claimNextResult: { pr, phase: "review" } }),
      async claimNext(principal, input, accountScope) {
        capturedAgentId = resolveClaimNextInput(
          principal,
          input,
          accountScope,
        ).agentId;
        return { pr, phase: "review" as const };
      },
    } as PullRequestServiceLike;

    const app = makeApp({
      prService: prServiceWithCapture,
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "my-agent", maxConcurrent: 3 }),
    });
    expect(res.status).toBe(200);
    expect(capturedAgentId).toBe("my-agent");
  });

  it("POST /prs/claim-next passes repos scope to service for agent tokens", async () => {
    let capturedRepos: string[] | undefined;
    const pr = makePr({
      id: "pr-8",
      reviewState: "pending",
      repo: SCOPED_REPO,
    });

    const prServiceWithCapture: PullRequestServiceLike = {
      ...fakePrService({ claimNextResult: { pr, phase: "review" } }),
      async claimNext(principal, input, accountScope) {
        capturedRepos = resolveClaimNextInput(
          principal,
          input,
          accountScope,
        ).repos;
        return { pr, phase: "review" as const };
      },
    } as PullRequestServiceLike;

    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
      prService: prServiceWithCapture,
    });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify({ maxConcurrent: 3 }),
    });
    expect(res.status).toBe(200);
    // Agent token must pass repos scope to the service
    expect(capturedRepos).toEqual([SCOPED_REPO]);
  });

  it("POST /prs/claim-next with admin token does not pass repos scope", async () => {
    let capturedRepos: string[] | undefined;
    const pr = makePr({ id: "pr-9", reviewState: "pending" });

    const prServiceWithCapture: PullRequestServiceLike = {
      ...fakePrService({ claimNextResult: { pr, phase: "review" } }),
      async claimNext(principal, input, accountScope) {
        capturedRepos = resolveClaimNextInput(
          principal,
          input,
          accountScope,
        ).repos;
        return { pr, phase: "review" as const };
      },
    } as PullRequestServiceLike;

    const app = makeApp({ prService: prServiceWithCapture });

    const res = await app.request("/prs/claim-next", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({ agentId: "admin-agent", maxConcurrent: 3 }),
    });
    expect(res.status).toBe(200);
    // Admin tokens bypass scope — repos must be undefined
    expect(capturedRepos).toBeUndefined();
  });

  // ─── POST /prs/:id/findings ───────────────────────────────────────────────

  it('POST /prs/:id/findings with source:"review", disposition:"resolved" persists the finding (200/201)', async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "resolved",
        source: "review",
        evidence: "Fixed in the follow-up commit.",
      }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as PrFinding;
    expect(body.ref).toBe("src/foo.ts:42");
    expect(body.disposition).toBe("resolved");
    expect(body.source).toBe("review");
    expect(appendFindingCalls).toHaveLength(1);
    expect(appendFindingCalls[0]?.prId).toBe("pr-1");
    expect(appendFindingCalls[0]?.disposition).toBe("resolved");
    expect(appendFindingCalls[0]?.source).toBe("review");
  });

  it('POST /prs/:id/findings with source:"patch", disposition:"resolved" succeeds (fixed-thread evidence, as written by patch lane-findings 5c.5)', async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    // Same body shape as the curl in
    // plugins/shipwright/references/patch/lane-findings.md (fixed-thread write).
    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "thread:PRRT_abc@1",
        disposition: "resolved",
        source: "patch",
        evidence: "8e3dc26b6fb4e5643619d1106d4ecea688d713d2",
        agentId: "agent-1",
      }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as PrFinding;
    expect(body.ref).toBe("thread:PRRT_abc@1");
    expect(body.disposition).toBe("resolved");
    expect(body.source).toBe("patch");
    expect(appendFindingCalls).toHaveLength(1);
    expect(appendFindingCalls[0]?.disposition).toBe("resolved");
    expect(appendFindingCalls[0]?.source).toBe("patch");
  });

  it('POST /prs/:id/findings with source:"patch", disposition:"superseded" returns 400 (authority violation)', async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "superseded",
        source: "patch",
        evidence: "Claims a later fix superseded this.",
      }),
    });
    expect(res.status).toBe(400);
    // The service must never be called — the rejection is enforced server-side
    // before persistence, not merely a downstream validation.
    expect(appendFindingCalls).toHaveLength(0);
  });

  it('POST /prs/:id/findings with source:"patch", disposition:"rejected" succeeds (rebuttal)', async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "rejected",
        source: "patch",
        evidence: "Not a real issue — false positive.",
      }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as PrFinding;
    expect(body.disposition).toBe("rejected");
    expect(body.source).toBe("patch");
    expect(appendFindingCalls).toHaveLength(1);
  });

  it('POST /prs/:id/findings with source:"review", disposition:"superseded" succeeds (review has no restriction)', async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "superseded",
        source: "review",
        evidence: "Superseded by a later review finding.",
      }),
    });
    expect([200, 201]).toContain(res.status);
  });

  it("POST /prs/:id/findings returns 400 when ref is an empty string", async () => {
    // Zod's z.string() body-schema check accepts an empty string (it isn't
    // .min(1)), so this exercises the handler's own `!ref` truthiness check
    // rather than being intercepted by the OpenAPIHono request validator.
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "",
        disposition: "resolved",
        source: "review",
        evidence: "Fixed in the follow-up commit.",
      }),
    });
    expect(res.status).toBe(400);
    // The service must never be called — validation fails before persistence.
    expect(appendFindingCalls).toHaveLength(0);
  });

  it("POST /prs/:id/findings returns 400 when evidence is an empty string", async () => {
    // Same rationale as the empty-ref case above — z.string() lets an empty
    // string reach the handler, which is where evidence's `!evidence` check
    // actually rejects it.
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "resolved",
        source: "review",
        evidence: "",
      }),
    });
    expect(res.status).toBe(400);
    expect(appendFindingCalls).toHaveLength(0);
  });

  it("POST /prs/:id/findings returns 404 when the PR does not exist", async () => {
    const app = makeApp({
      prService: fakePrService({
        store: new Map(),
        appendFindingResult: new NotFoundError("pr not found"),
      }),
    });

    const res = await app.request("/prs/missing/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "resolved",
        source: "review",
        evidence: "evidence",
      }),
    });
    expect(res.status).toBe(404);
  });

  it("POST /prs/:id/findings includes agentId in the response when provided in the request body", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "resolved",
        source: "review",
        evidence: "Fixed in the follow-up commit.",
        agentId: "agent-xyz789",
      }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as PrFinding;
    expect(body.agentId).toBe("agent-xyz789");
    expect(appendFindingCalls).toHaveLength(1);
    expect(appendFindingCalls[0]?.agentId).toBe("agent-xyz789");
  });

  it("POST /prs/:id/findings succeeds when agentId is omitted from the request body", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const appendFindingCalls: CapturedAppendFindingCall[] = [];
    const app = makeApp({
      prService: fakePrService({ store, appendFindingCalls }),
    });

    const res = await app.request("/prs/pr-1/findings", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify({
        ref: "src/foo.ts:42",
        disposition: "resolved",
        source: "review",
        evidence: "Fixed in the follow-up commit.",
      }),
    });
    expect([200, 201]).toContain(res.status);
    const _body = (await res.json()) as PrFinding;
    expect(appendFindingCalls).toHaveLength(1);
    expect(appendFindingCalls[0]?.agentId).toBeUndefined();
  });

  // ─── GET /prs/:id includes findings[] ─────────────────────────────────────

  it("GET /prs/:id response includes findings: PrFinding[]", async () => {
    const findings = [
      makeFinding({ id: "finding-1", prRecordId: "pr-1" }),
      makeFinding({
        id: "finding-2",
        prRecordId: "pr-1",
        ref: "src/bar.ts:7",
        disposition: "rejected",
        source: "patch",
      }),
    ];
    const app = makeApp({
      prService: fakePrService({
        getResult: makePr({ id: "pr-1", findings } as Partial<PullRequest>),
      }),
    });
    const res = await app.request("/prs/pr-1", { headers: adminAuth() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PullRequest & { findings: PrFinding[] };
    expect(body.findings).toHaveLength(2);
    expect(body.findings[0].ref).toBe("src/foo.ts:1");
    expect(body.findings[1].disposition).toBe("rejected");
  });

  // ─── GET /prs/:id/events ───────────────────────────────────────────────────

  it("GET /prs/:id/events returns 401 without auth", async () => {
    const app = makeApp();
    const res = await app.request("/prs/pr-1/events");
    expect(res.status).toBe(401);
  });

  it("GET /prs/:id/events returns 404 when the PR does not exist", async () => {
    const app = makeApp({
      prService: fakePrService({
        store: new Map(),
        eventsResult: new NotFoundError("pr not found"),
      }),
    });

    const res = await app.request("/prs/missing/events", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(404);
  });

  it("GET /prs/:id/events returns 200 with an events array in ascending `at` order, plus total/limit", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const events = [
      makeEvent({
        id: "event-1",
        field: "reviewState",
        oldValue: "pending",
        newValue: "in_progress",
        method: "claim",
        at: "2026-08-17T00:00:00.000Z",
      }),
      makeEvent({
        id: "event-2",
        field: "reviewState",
        oldValue: "in_progress",
        newValue: "posted",
        method: "complete",
        at: "2026-08-17T01:00:00.000Z",
      }),
    ];
    const app = makeApp({
      prService: fakePrService({
        store,
        eventsResult: { events, total: 2 },
      }),
    });

    const res = await app.request("/prs/pr-1/events", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: PullRequestEvent[];
      total: number;
      limit: number;
    };
    expect(body.events).toHaveLength(2);
    expect(body.events[0]?.id).toBe("event-1");
    expect(body.events[0]?.at).toBe("2026-08-17T00:00:00.000Z");
    expect(body.events[1]?.id).toBe("event-2");
    expect(body.events[1]?.at).toBe("2026-08-17T01:00:00.000Z");
    expect(body.total).toBe(2);
    expect(typeof body.limit).toBe("number");
    expect(body).not.toHaveProperty("offset");
  });

  it("GET /prs/:id/events returns 200 with an empty array when the PR has zero events (not 404)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const app = makeApp({
      prService: fakePrService({
        store,
        eventsResult: { events: [], total: 0 },
      }),
    });

    const res = await app.request("/prs/pr-1/events", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      events: PullRequestEvent[];
      total: number;
    };
    expect(body.events).toEqual([]);
    expect(body.total).toBe(0);
  });

  it("GET /prs/:id/events?limit= parses limit and forwards it to the service", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const getEventsCalls: Array<{
      prId: string;
      opts?: { limit?: number };
    }> = [];
    const app = makeApp({
      prService: fakePrService({
        store,
        eventsResult: { events: [], total: 0 },
        getEventsCalls,
      }),
    });

    const res = await app.request("/prs/pr-1/events?limit=10", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    expect(getEventsCalls).toHaveLength(1);
    expect(getEventsCalls[0]?.prId).toBe("pr-1");
    expect(getEventsCalls[0]?.opts?.limit).toBe(10);
  });

  it("GET /prs/:id/events without limit leaves it undefined (service applies defaults)", async () => {
    const store = new Map<string, PullRequest>();
    store.set("pr-1", makePr({ id: "pr-1" }));
    const getEventsCalls: Array<{
      prId: string;
      opts?: { limit?: number };
    }> = [];
    const app = makeApp({
      prService: fakePrService({
        store,
        eventsResult: { events: [], total: 0 },
        getEventsCalls,
      }),
    });

    const res = await app.request("/prs/pr-1/events", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    expect(getEventsCalls).toHaveLength(1);
    expect(getEventsCalls[0]?.opts?.limit).toBeUndefined();
  });

  // ─── POST /prs/census (POM-1.1) ───────────────────────────────────────────

  it("POST /prs/census creates a new row with phase=null, reviewState=pending, staged=false, and the supplied fields", async () => {
    const app = makeApp();
    const res = await app.request("/prs/census?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        {
          repo: ADMIN_REPO,
          prNumber: 100,
          origin: "ci",
          authorLogin: "renovate[bot]",
          headRef: "renovate/some-dep",
          title: "Bump some-dep",
          state: "merged",
          mergedAt: "2026-01-05T00:00:00.000Z",
          prCreatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: PullRequest[] };
    expect(body.prs).toHaveLength(1);
    const pr = body.prs[0];
    expect(pr.repo).toBe(ADMIN_REPO);
    expect(pr.prNumber).toBe(100);
    expect(pr.phase).toBeNull();
    expect(pr.reviewState).toBe("pending");
    expect(pr.staged).toBe(false);
    expect(pr.origin).toBe("ci");
    expect(pr.authorLogin).toBe("renovate[bot]");
    expect(pr.headRef).toBe("renovate/some-dep");
    expect(pr.title).toBe("Bump some-dep");
    expect(pr.state).toBe("merged");
    expect(pr.mergedAt).toBe("2026-01-05T00:00:00.000Z");
  });

  it("POST /prs/census on an existing row updates authorLogin/headRef/title/state/mergedAt unconditionally but leaves a non-null origin unchanged", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        repo: ADMIN_REPO,
        prNumber: 42,
        origin: "human",
        authorLogin: "old-login",
        state: "open",
        claimedBy: "agent-x",
        phase: "review",
        reviewState: "in_progress",
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request("/prs/census?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify([
        {
          repo: ADMIN_REPO,
          prNumber: 42,
          origin: "ci",
          authorLogin: "new-login",
          state: "merged",
          mergedAt: "2026-02-01T00:00:00.000Z",
        },
      ]),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { prs: PullRequest[] };
    const pr = body.prs[0];
    // Unconditional fields update...
    expect(pr.authorLogin).toBe("new-login");
    expect(pr.state).toBe("merged");
    expect(pr.mergedAt).toBe("2026-02-01T00:00:00.000Z");
    // ...but a non-null origin is left unchanged (first-write-wins)...
    expect(pr.origin).toBe("human");
    // ...and claim/phase/reviewState fields are left untouched.
    expect(pr.claimedBy).toBe("agent-x");
    expect(pr.phase).toBe("review");
    expect(pr.reviewState).toBe("in_progress");
  });

  it("POST /prs/census with more than 200 entries returns 400", async () => {
    const app = makeApp();
    const entries = Array.from({ length: 201 }, (_, i) => ({
      repo: ADMIN_REPO,
      prNumber: i + 1,
    }));
    const res = await app.request("/prs/census?accountId=default", {
      method: "POST",
      headers: { ...adminAuth(), "content-type": "application/json" },
      body: JSON.stringify(entries),
    });
    expect(res.status).toBe(400);
  });

  it("POST /prs/census returns 403 for an agent token when an entry's repo is out of scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
    });
    const res = await app.request("/prs/census?accountId=default", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify([{ repo: "other-org/other-repo", prNumber: 1 }]),
    });
    expect(res.status).toBe(403);
  });

  it("POST /prs/census returns 200 for an agent token when the entry's repo is in scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
    });
    const res = await app.request("/prs/census?accountId=default", {
      method: "POST",
      headers: { ...agentAuth(), "content-type": "application/json" },
      body: JSON.stringify([{ repo: SCOPED_REPO, prNumber: 1 }]),
    });
    expect(res.status).toBe(200);
  });

  // ─── GET /prs/census/cursor (POM-1.1) ─────────────────────────────────────

  it("GET /prs/census/cursor returns the max mergedAt among rows with a non-null origin", async () => {
    const store = new Map<string, PullRequest>();
    store.set(
      "pr-1",
      makePr({
        id: "pr-1",
        repo: ADMIN_REPO,
        prNumber: 1,
        origin: "shipwright",
        mergedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    store.set(
      "pr-2",
      makePr({
        id: "pr-2",
        repo: ADMIN_REPO,
        prNumber: 2,
        origin: "ci",
        mergedAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    // A row with origin:null must not be considered, even with a later mergedAt.
    store.set(
      "pr-3",
      makePr({
        id: "pr-3",
        repo: ADMIN_REPO,
        prNumber: 3,
        origin: null,
        mergedAt: "2026-06-01T00:00:00.000Z",
      }),
    );
    const app = makeApp({ prService: fakePrService({ store }) });

    const res = await app.request(
      `/prs/census/cursor?repo=${encodeURIComponent(ADMIN_REPO)}&accountId=default`,
      { headers: adminAuth() },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cursor: string | null };
    expect(body.cursor).toBe("2026-03-01T00:00:00.000Z");
  });

  it("GET /prs/census/cursor returns { cursor: null } when no origin-stamped row exists", async () => {
    const app = makeApp();
    const res = await app.request(
      `/prs/census/cursor?repo=${encodeURIComponent(ADMIN_REPO)}&accountId=default`,
      { headers: adminAuth() },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { cursor: string | null };
    expect(body.cursor).toBeNull();
  });

  it("GET /prs/census/cursor returns 403 for an agent token when repo is out of scope", async () => {
    const app = makeApp({
      tokenService: fakeAgentTokenService(),
      scopeResolver: makeScopeResolver([SCOPED_REPO]),
    });
    const res = await app.request(
      "/prs/census/cursor?repo=other-org/other-repo",
      { headers: agentAuth() },
    );
    expect(res.status).toBe(403);
  });

  // ─── GET /prs?origin=a,b (POM-1.1) ─────────────────────────────────────────

  it("GET /prs?origin=shipwright,ci forwards the parsed origin list to the service", async () => {
    const capturedListFilters: PullRequestListFilters[] = [];
    const app = makeApp({
      prService: fakePrService({ capturedListFilters }),
    });
    const res = await app.request("/prs?origin=shipwright,ci", {
      headers: adminAuth(),
    });
    expect(res.status).toBe(200);
    expect(capturedListFilters[0]?.origin).toEqual(["shipwright", "ci"]);
  });
});
