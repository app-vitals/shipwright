/**
 * task-store/src/document-service.ts
 * DocumentService — registers, lists and patches planning documents (PLU-2.2).
 *
 * A PlanDocument is one numbered spec (or the session's single plan) living as
 * a file in the session's home repo, keyed by [accountId, session, kind,
 * number]. register() is idempotent on that key: re-registering updates the
 * mutable fields (repo, path, prUrl, repos, originTaskId, ...) on the one row.
 * The pluginVersion/model/ranBy stamp is not mutable: the first stamp wins.
 * PR status and planned-ness are derived at read time (document-derived.ts),
 * never stored. The document carries no owner of its own: an `owner` on the
 * input is only resolved to a principal (never stored) that seeds the session's
 * ownerId.
 *
 * register() also ensures the [accountId, session] Session row exists (until
 * now sessions were created only as a side effect of task writes), sets the
 * session's `ownerId` from the FIRST document that carries an owner — never
 * overwritten afterwards — and sets `homeRepo` when empty. Both are
 * conditional UPDATEs (`WHERE ownerId IS NULL`) so concurrent first
 * registrations cannot overwrite each other.
 *
 * Scope: registering requires the document's home repo to be in the caller's
 * repo scope (`repos: null` = admin = unrestricted). Reads (list) show a
 * document when its home repo OR any target repo is in the token's scope
 * (PLU-2.3); patches keep the stricter home-repo rule. Anything outside the
 * scope behaves as not-found.
 */

import type { Principal } from "./access-policy.ts";
import type { AccountLookup } from "./account-lookup.ts";
import { resolveCreateAccount, resolveWriteAccount } from "./account-scope.ts";
import {
  type PlanDocumentView,
  withDerivedFields,
} from "./document-derived.ts";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.ts";
import type {
  PlanDocument,
  PlanDocumentKind,
  PlanDocumentRanBy,
  Prisma,
  PrismaClient,
} from "./index.ts";
import {
  lookupPrincipalSafe,
  type PrincipalLookup,
  type SessionPrincipal,
} from "./owner-sync.ts";
import type { OwnerType } from "./owner-types.ts";
import { withSessionPrincipal } from "./session-owner.ts";
import { isBlankSession } from "./session-service.ts";
import { closeOutTask } from "./task-close-out.ts";

/** Caller identity; the service applies its account and repo scope. */
export type DocumentScope = Principal;

export interface RegisterDocumentInput {
  session: string;
  kind: PlanDocumentKind;
  /** Required for specs; plans are always 1. */
  number?: number;
  repo: string;
  path: string;
  /**
   * Not stored on the document: sets the session's owner when the session
   * has none (first one wins).
   */
  owner?: string | null;
  /** ACM-3.1: principal id behind `owner` (AccountMember.id or Agent.id). */
  ownerId?: string | null;
  ownerType?: OwnerType | null;
  repos?: string[];
  prUrl?: string | null;
  originTaskId?: string | null;
  /** quality-recording 4.1: the stamp of the run writing the document. */
  pluginVersion?: string | null;
  model?: string | null;
  ranBy?: PlanDocumentRanBy | null;
}

export interface PatchDocumentInput {
  prUrl?: string | null;
}

export interface DocumentListFilters {
  session?: string;
  kind?: PlanDocumentKind;
  planned?: boolean;
}

/**
 * The client surface register() writes through. Satisfied by a
 * `$transaction` callback's `tx`, so a caller can register a document inside
 * its own transaction (PWE-3.1, POST /sessions/{slug}/plan).
 */
export type DocumentTxClient = Pick<
  Prisma.TransactionClient,
  "session" | "planDocument" | "task"
>;

/** Data a create caller passes for account resolution. */
export interface DocumentCreateOptions {
  /** Resolves an admin write's account by repo when it names none. */
  accountLookup?: AccountLookup;
}

/** The subset of DocumentService the routes depend on. */
export interface DocumentServiceLike {
  /**
   * register() for a request: resolves the account to write to from the
   * principal. An agent's own; an admin's `?accountId=` (already folded into
   * its principal); else, for a document naming a repo, the account lookup by
   * its home and target repos (422 listing the choices, 503 on a failed
   * lookup); with no repo or no lookup, a 422 (never the default account).
   */
  create(
    input: RegisterDocumentInput,
    scope: DocumentScope,
    options?: DocumentCreateOptions,
  ): Promise<PlanDocument>;
  register(
    input: RegisterDocumentInput,
    accountId: string,
    scope: DocumentScope,
    tx?: DocumentTxClient,
    sessionPrincipal?: SessionPrincipal | null,
  ): Promise<PlanDocument>;
  list(
    filters: DocumentListFilters,
    scope: DocumentScope,
  ): Promise<{ documents: PlanDocumentView[]; total: number }>;
  patch(
    id: string,
    patch: PatchDocumentInput,
    scope: DocumentScope,
  ): Promise<PlanDocument>;
}

/** Only defined keys: `undefined` means "leave untouched" on re-registration. */
function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

export class DocumentService implements DocumentServiceLike {
  constructor(
    private prisma: PrismaClient,
    /** ACM-8.1: resolves an owner email to a principal; absent means no lookup. */
    private lookupPrincipal?: PrincipalLookup,
  ) {}

  /**
   * ACM-8.1: the principal to stamp on the session when this write sets its
   * owner (first one wins). Looked up here, before any transaction opens.
   * Callers that pass their own `tx` (the plan service) resolve it first and
   * hand it in; without it a caller-owned transaction gets a null principal.
   */
  async resolveSessionPrincipal(
    input: Pick<RegisterDocumentInput, "owner" | "ownerId">,
  ): Promise<SessionPrincipal | null> {
    if (!input.owner || input.ownerId) return null;
    return lookupPrincipalSafe(input.owner, this.lookupPrincipal);
  }

  async create(
    input: RegisterDocumentInput,
    scope: DocumentScope,
    options: DocumentCreateOptions = {},
  ): Promise<PlanDocument> {
    // multi-account-3.2: an admin document without ?accountId= goes to the
    // one account its home and target repos resolve to. A missing repo is
    // left for register's 400 rather than asking for an account.
    const accountId = input.repo
      ? await resolveCreateAccount(
          scope.accountId,
          undefined,
          [input.repo, ...(input.repos ?? [])],
          options.accountLookup,
        )
      : resolveWriteAccount(scope);
    return this.register(input, accountId, scope);
  }

  /**
   * Pass `tx` to run inside a caller-owned transaction (PWE-3.1): no
   * transaction is opened here and a throw rolls back the caller's whole
   * transaction. Without it, register() runs in its own transaction.
   */
  async register(
    input: RegisterDocumentInput,
    accountId: string,
    scope: DocumentScope,
    tx?: DocumentTxClient,
    sessionPrincipal?: SessionPrincipal | null,
  ): Promise<PlanDocument> {
    if (isBlankSession(input.session)) {
      throw new BadRequestError("session is required");
    }
    if (!input.repo) throw new BadRequestError("repo is required");
    if (!input.path) throw new BadRequestError("path is required");
    if (scope.repos !== null && !scope.repos.includes(input.repo)) {
      throw new ForbiddenError(
        `repo '${input.repo}' is not in the token's repo scope`,
      );
    }

    let number: number;
    if (input.kind === "plan") {
      if (input.number !== undefined && input.number !== 1) {
        throw new BadRequestError("a plan's number is always 1");
      }
      number = 1;
    } else {
      if (input.number === undefined) {
        throw new BadRequestError("number is required for a spec");
      }
      number = input.number;
    }

    const slug = input.session;
    const principal =
      sessionPrincipal !== undefined || tx
        ? (sessionPrincipal ?? null)
        : await this.resolveSessionPrincipal(input);
    const mutable = definedOnly({
      repo: input.repo,
      path: input.path,
      repos: input.repos,
      prUrl: input.prUrl,
      originTaskId: input.originTaskId,
    });
    // First stamp wins: the stamp is written on create, and on re-registration
    // only into a row that has none yet (see below) — never via `update`.
    const stamp = definedOnly({
      pluginVersion: input.pluginVersion ?? undefined,
      model: input.model ?? undefined,
      ranBy: input.ranBy ?? undefined,
    });

    const write = async (tx: DocumentTxClient): Promise<PlanDocument> => {
      // The upsert below rewrites `repo` on an existing row, so a scoped token
      // must also own the existing document — otherwise it could overwrite and
      // re-home another repo's row. Checked before any write so an
      // out-of-scope key mutates nothing. The message does not name the owner.
      if (scope.repos !== null) {
        const existing = await tx.planDocument.findUnique({
          where: {
            accountId_session_kind_number: {
              accountId,
              session: slug,
              kind: input.kind,
              number,
            },
          },
          select: { repo: true },
        });
        if (existing && !scope.repos.includes(existing.repo)) {
          throw new ForbiddenError(
            "document is owned by a repo outside the token's repo scope",
          );
        }
      }

      // Ensure the session row — target-less ON CONFLICT DO NOTHING, same
      // race-safe shape as SessionService.upsert().
      await tx.session.createMany({
        data: [{ slug, accountId }],
        skipDuplicates: true,
      });
      // ACM-5.2: the email is only resolved to a principal, never stored.
      // First owner wins: only a session with no principal yet is filled.
      const ownerId = input.ownerId ?? principal?.id;
      if (ownerId) {
        await tx.session.updateMany({
          where: { accountId, slug, ownerId: null },
          data: {
            ownerId,
            ownerType: input.ownerType ?? principal?.type ?? null,
          },
        });
      }
      await tx.session.updateMany({
        where: { accountId, slug, homeRepo: null },
        data: { homeRepo: input.repo },
      });

      const doc = await tx.planDocument.upsert({
        where: {
          accountId_session_kind_number: {
            accountId,
            session: slug,
            kind: input.kind,
            number,
          },
        },
        create: {
          accountId,
          session: slug,
          kind: input.kind,
          number,
          ...mutable,
          ...stamp,
        } as never,
        update: mutable,
      });
      // Conditional on the row still being unstamped, so concurrent
      // registrations cannot overwrite each other.
      let stored = doc;
      if (
        Object.keys(stamp).length > 0 &&
        !doc.pluginVersion &&
        !doc.model &&
        !doc.ranBy
      ) {
        const { count } = await tx.planDocument.updateMany({
          where: {
            id: doc.id,
            pluginVersion: null,
            model: null,
            ranBy: null,
          },
          data: stamp,
        });
        if (count > 0) stored = { ...doc, ...stamp };
      }

      // A spec written for an initiative/idea/prd task links and closes it
      // (source = the spec path). Already-closed: link only; other: untouched.
      if (input.kind === "spec" && input.originTaskId) {
        await closeOutTask(tx, {
          accountId,
          taskId: input.originTaskId,
          link: "specDocumentId",
          documentId: doc.id,
          documentPath: input.path,
          scopeRepos: scope.repos,
          now: new Date(),
        });
      }
      return withSessionPrincipal(tx, stored);
    };
    return tx ? write(tx) : this.prisma.$transaction(write);
  }

  async list(
    filters: DocumentListFilters = {},
    scope: DocumentScope,
  ): Promise<{ documents: PlanDocumentView[]; total: number }> {
    const and: object[] = [];
    if (scope.accountId !== null) and.push({ accountId: scope.accountId });
    if (scope.repos !== null) {
      // PLU-2.3: visible through the home repo OR any target repo.
      and.push({
        OR: [
          { repo: { in: scope.repos } },
          { repos: { hasSome: scope.repos } },
        ],
      });
    }
    if (filters.session !== undefined)
      and.push({ session: { equals: filters.session, mode: "insensitive" } });
    if (filters.kind !== undefined) and.push({ kind: filters.kind });
    // planned is derived from tasks (specDocumentId) — it is filtered in
    // memory below, once the derived fields are known.
    if (filters.planned !== undefined) and.push({ kind: "spec" });
    const where = and.length ? { AND: and } : {};
    const rows = await this.prisma.planDocument.findMany({
      where,
      orderBy: [{ session: "asc" }, { kind: "asc" }, { number: "asc" }],
    });
    let documents = await withDerivedFields(this.prisma, rows);
    if (filters.planned === false) {
      // Unplanned = specs no task references and whose PR was not closed
      // (a closed spec PR means the spec was abandoned).
      documents = documents.filter(
        (d) => d.planned === false && d.prState !== "closed",
      );
    } else if (filters.planned === true) {
      documents = documents.filter((d) => d.planned === true);
    }
    return { documents, total: documents.length };
  }

  async patch(
    id: string,
    patch: PatchDocumentInput,
    scope: DocumentScope,
  ): Promise<PlanDocument> {
    const existing = await this.prisma.planDocument.findUnique({
      where: { id },
    });
    if (
      !existing ||
      (scope.accountId !== null && existing.accountId !== scope.accountId) ||
      (scope.repos !== null && !scope.repos.includes(existing.repo))
    ) {
      throw new NotFoundError("document not found");
    }
    const updated = await this.prisma.planDocument.update({
      where: { id },
      data: definedOnly({ prUrl: patch.prUrl }),
    });
    return withSessionPrincipal(this.prisma, updated);
  }
}
