/**
 * task-store/src/token-service.ts
 * TaskTokenService — scoped API tokens for task-store authentication.
 *
 * The raw token (64-char hex) is returned once at creation; only the SHA-256
 * hash is persisted. Validation is O(1) via the unique index on `token`.
 *
 * A successful validation records `lastUsedAt`, at most once an hour per token,
 * without making the request wait for the write.
 */

import { createHash, randomBytes } from "node:crypto";
import { assertAdminForbidden, type Principal } from "./access-policy.ts";
import { type Clock, SystemClock } from "./clock.ts";
import { BadRequestError, ForbiddenError } from "./errors.ts";
import type { PrismaClient, TaskToken } from "./index.ts";

export type { TaskToken };

interface TaskTokenValidated {
  /** The TaskToken row id. */
  id: string;
  /** null = admin token; set = agent token scoped to this agent ID. */
  agentId: string | null;
  /** true = read-only token: the auth middleware rejects every write with 403. */
  readOnly?: boolean;
}

/**
 * A token row as seen through TokenServiceLike. `readOnly` is optional so
 * callers and test doubles that predate the column still type-check; an absent
 * value means writable.
 */
export type TaskTokenRecord = Omit<TaskToken, "readOnly"> & {
  readOnly?: boolean;
};

/** The subset of TaskTokenService the auth middleware and routes depend on. */
export interface TokenServiceLike {
  create(
    principal: Principal,
    label?: string,
    agentId?: string,
    readOnly?: boolean,
  ): Promise<{ token: TaskTokenRecord; rawToken: string }>;
  validate(raw: string): Promise<TaskTokenValidated | null>;
  revoke(
    principal: Principal,
    tokenId: string,
  ): Promise<TaskTokenRecord | null>;
  list(principal: Principal): Promise<TaskTokenRecord[]>;
  update(
    principal: Principal,
    tokenId: string,
    data: { label?: string; agentId?: string },
  ): Promise<TaskTokenRecord | null>;
}

/** `lastUsedAt` is rewritten only once it is more than this old. */
const LAST_USED_INTERVAL_MS = 60 * 60 * 1000;

/** Label of the bootstrap admin seed token. */
const SEED_LABEL = "seed";
/** Label of the bootstrap read-only seed token. */
const SEED_READONLY_LABEL = "seed-readonly";

/**
 * Token management is admin-only: agent principals get 403. Every
 * TaskTokenService management method calls this; the tokens routes also call
 * it before request validation so a denied caller gets 403, not a
 * body-validation error.
 */
export function assertTokenAdmin(principal: Principal): void {
  assertAdminForbidden(principal, "token management requires an admin token");
}

/**
 * Access to the token routes: no read-only token, whatever its scope, and
 * then admin only. Token records carry the stored hash, so a read is as
 * restricted as a write.
 */
export function assertTokenRouteAccess(
  principal: Principal,
  readOnly: boolean,
): void {
  if (readOnly) {
    throw new ForbiddenError("read-only tokens cannot access token routes");
  }
  assertTokenAdmin(principal);
}

/** What any authenticated caller may learn about its own token. */
export interface CallerIdentity {
  readOnly: boolean;
  /** null = admin token. */
  agentId: string | null;
}

export function callerIdentity(
  principal: Principal,
  readOnly: boolean,
): CallerIdentity {
  return { readOnly, agentId: principal.agentId };
}

/**
 * A given agentId must be a non-blank string: null or "" must never be stored.
 * Omit it (undefined) for an admin token on create, or to keep it on update.
 */
function assertAgentId(agentId: unknown): void {
  if (agentId === undefined) return;
  if (typeof agentId !== "string" || agentId.trim() === "") {
    throw new BadRequestError("agentId must be a non-empty string");
  }
}

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function generateRawToken(): string {
  return randomBytes(32).toString("hex");
}

export class TaskTokenService implements TokenServiceLike {
  private readonly lastUsedWrites = new Set<Promise<void>>();

  constructor(
    private prisma: PrismaClient,
    private clock: Clock = SystemClock(),
  ) {}

  /**
   * Create a new token. Returns the persisted record plus the raw token —
   * the only opportunity to read the raw value.
   */
  async create(
    principal: Principal,
    label?: string,
    agentId?: string,
    readOnly?: boolean,
  ): Promise<{ token: TaskToken; rawToken: string }> {
    assertTokenAdmin(principal);
    assertAgentId(agentId);
    const rawToken = generateRawToken();
    const hashed = hashToken(rawToken);
    const token = await this.prisma.taskToken.create({
      data: {
        token: hashed,
        label: label ?? null,
        agentId: agentId ?? null,
        readOnly: readOnly ?? false,
      },
    });
    return { token, rawToken };
  }

  /**
   * Validate a raw token. Returns { id } when valid and not revoked,
   * or null when the token is unknown or revoked. A valid token has its
   * last-used time recorded in the background.
   */
  async validate(raw: string): Promise<TaskTokenValidated | null> {
    if (!raw) return null;
    const hashed = hashToken(raw);
    const record = await this.prisma.taskToken.findUnique({
      where: { token: hashed },
    });
    if (!record || record.revokedAt !== null) return null;
    this.recordLastUsed(record);
    return {
      id: record.id,
      agentId: record.agentId,
      readOnly: record.readOnly,
    };
  }

  /** Wait for the last-used writes validate() has started. */
  async flushLastUsed(): Promise<void> {
    await Promise.all(this.lastUsedWrites);
  }

  private recordLastUsed({ id, lastUsedAt }: TaskToken): void {
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - LAST_USED_INTERVAL_MS);
    // Skips the write on the common path; the WHERE below is what holds when
    // several requests read the same stale row at once.
    if (lastUsedAt && lastUsedAt >= cutoff) return;
    const write = this.writeLastUsed(id, now, cutoff).finally(() => {
      this.lastUsedWrites.delete(write);
    });
    this.lastUsedWrites.add(write);
  }

  /** Never rejects: a failed write must not fail the request. */
  private async writeLastUsed(
    id: string,
    now: Date,
    cutoff: Date,
  ): Promise<void> {
    try {
      await this.prisma.taskToken.updateMany({
        where: {
          id,
          revokedAt: null,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }],
        },
        data: { lastUsedAt: now },
      });
    } catch (err: unknown) {
      // Only the error's code or name: Prisma messages can echo the query
      // arguments.
      const { code, name } = (err ?? {}) as { code?: string; name?: string };
      console.error(
        `[task-store] could not record last use of token ${id}: ${code ?? name ?? "unknown error"}`,
      );
    }
  }

  /**
   * Revoke a token by id. Returns the updated record, or null if not found.
   * Re-throws all errors other than Prisma's "record not found" (P2025).
   */
  async revoke(
    principal: Principal,
    tokenId: string,
  ): Promise<TaskToken | null> {
    assertTokenAdmin(principal);
    try {
      return await this.prisma.taskToken.update({
        where: { id: tokenId },
        data: { revokedAt: this.clock.now() },
      });
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "P2025"
      ) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Update a token's label and/or agentId. Returns the updated record, or null if not found.
   * An omitted (undefined) field is left unchanged; agentId cannot be cleared.
   * Throws an error if the token is already revoked.
   * Re-throws all errors other than Prisma's "record not found" (P2025).
   */
  async update(
    principal: Principal,
    tokenId: string,
    data: { label?: string; agentId?: string },
  ): Promise<TaskToken | null> {
    assertTokenAdmin(principal);
    assertAgentId(data.agentId);
    try {
      // Fetch the token first to check if it's revoked.
      const existing = await this.prisma.taskToken.findUnique({
        where: { id: tokenId },
      });

      if (!existing) return null;

      // Check if the token is revoked
      if (existing.revokedAt !== null) {
        const err = new Error("token is revoked");
        (err as { code?: string }).code = "REVOKED";
        throw err;
      }

      // Build the update data from provided fields only
      const updateData: { label?: string; agentId?: string } = {};
      if (data.label !== undefined) updateData.label = data.label;
      if (data.agentId !== undefined) updateData.agentId = data.agentId;

      // Update only the provided fields
      return await this.prisma.taskToken.update({
        where: { id: tokenId },
        data: updateData,
      });
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "P2025"
      ) {
        return null;
      }
      throw err;
    }
  }

  /** List all tokens (hash + metadata, never the raw value). */
  async list(principal: Principal): Promise<TaskToken[]> {
    assertTokenAdmin(principal);
    return this.prisma.taskToken.findMany({ orderBy: { createdAt: "asc" } });
  }

  /**
   * Seed the bootstrap admin token. In one transaction: upserts the hash of
   * `rawToken` as an admin token (agentId: null, label "seed") with revokedAt
   * cleared, and revokes every other not-yet-revoked row labelled "seed" — so
   * rotating the seed invalidates the previous value, and rotating back to an
   * earlier value revives it. Rows with other labels are untouched. Throws
   * if the hash already exists with a different label or readOnly flag.
   * Returns the number of rows revoked. No-ops (returns 0) when `rawToken` is
   * empty. Revocation is immediate: validate() reads the database every call.
   */
  async seed(rawToken: string): Promise<number> {
    return this.seedLabelled(rawToken, SEED_LABEL, false);
  }

  /**
   * Seed the bootstrap read-only token (all accounts: agentId null, readOnly
   * true, label "seed-readonly"). Same rotate-on-change behaviour as seed(),
   * scoped to its own label so the two seeds never revoke each other.
   */
  async seedReadOnly(rawToken: string): Promise<number> {
    return this.seedLabelled(rawToken, SEED_READONLY_LABEL, true);
  }

  private async seedLabelled(
    rawToken: string,
    label: string,
    readOnly: boolean,
  ): Promise<number> {
    if (!rawToken) return 0;
    const hashed = hashToken(rawToken);
    return this.prisma.$transaction(async (tx) => {
      // The upsert's update branch only clears revokedAt, so a pre-existing
      // row with this hash under another label or scope would keep it (e.g.
      // a read-only seed equal to the admin seed would stay writable). Fail
      // loudly instead of silently seeding the wrong scope.
      const existing = await tx.taskToken.findUnique({
        where: { token: hashed },
        select: { label: true, readOnly: true },
      });
      if (
        existing &&
        (existing.label !== label || existing.readOnly !== readOnly)
      ) {
        throw new Error(
          `seed token for label "${label}" (readOnly=${readOnly}) matches an existing token with label "${existing.label}" (readOnly=${existing.readOnly}); use a distinct value`,
        );
      }
      await tx.taskToken.upsert({
        where: { token: hashed },
        update: { revokedAt: null },
        create: { token: hashed, agentId: null, label, readOnly },
      });
      const { count } = await tx.taskToken.updateMany({
        where: { label, revokedAt: null, NOT: { token: hashed } },
        data: { revokedAt: this.clock.now() },
      });
      return count;
    });
  }
}
