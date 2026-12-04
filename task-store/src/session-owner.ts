/**
 * Session is the only owner (ACM-8.6). Tasks and plan documents store no owner
 * of their own: every read resolves the owner of the row's session, matched on
 * (accountId, session slug) so a same-slug session in another account never
 * leaks across. A row with no session (or whose session row does not exist)
 * has a null owner.
 *
 * Lookups are batched: one query per page of rows, never one per row.
 */

import type { Prisma } from "../prisma/client/client.ts";
import { isAccountScoped } from "./account-scope.ts";
import { isOwnerType, type OwnerType } from "./owner-types.ts";

export interface SessionOwner {
  /** Deprecated (ACM-5.2): the email is not stored, so this is always null. */
  owner: string | null;
  ownerId: string | null;
  ownerType: OwnerType | null;
}

export const NO_SESSION_OWNER: SessionOwner = {
  owner: null,
  ownerId: null,
  ownerType: null,
};

/** The Prisma surface these helpers need — satisfied by a client or a tx. */
export interface SessionOwnerClient {
  session: {
    findMany(args: Prisma.SessionFindManyArgs): Promise<
      {
        accountId: string;
        slug: string;
        ownerId?: string | null;
        ownerType?: string | null;
      }[]
    >;
  };
}

/** Sessions are matched case-insensitively on slug (STI-1.1). */
export function sessionOwnerKey(accountId: string, slug: string): string {
  return `${accountId}\u0000${slug.toLowerCase()}`;
}

interface SessionRef {
  accountId: string;
  session: string | null;
}

/** Owners for a batch of rows with one query, keyed by sessionOwnerKey. */
export async function loadSessionOwners(
  prisma: SessionOwnerClient,
  rows: SessionRef[],
): Promise<Map<string, SessionOwner>> {
  const out = new Map<string, SessionOwner>();
  const slugsByAccount = new Map<string, Set<string>>();
  for (const r of rows) {
    if (r.session == null) continue;
    const set = slugsByAccount.get(r.accountId) ?? new Set<string>();
    set.add(r.session);
    slugsByAccount.set(r.accountId, set);
  }
  if (slugsByAccount.size === 0) return out;
  const found = await prisma.session.findMany({
    where: {
      OR: [...slugsByAccount].map(([accountId, slugs]) => ({
        accountId,
        slug: { in: [...slugs], mode: "insensitive" as const },
      })),
    },
    select: {
      accountId: true,
      slug: true,
      ownerId: true,
      ownerType: true,
    },
  });
  for (const s of found) {
    out.set(sessionOwnerKey(s.accountId, s.slug), {
      owner: null,
      ownerId: s.ownerId ?? null,
      ownerType: isOwnerType(s.ownerType) ? s.ownerType : null,
    });
  }
  return out;
}

export function ownerForRow(
  owners: Map<string, SessionOwner>,
  row: SessionRef,
): SessionOwner {
  if (row.session == null) return NO_SESSION_OWNER;
  return (
    owners.get(sessionOwnerKey(row.accountId, row.session)) ?? NO_SESSION_OWNER
  );
}

/** Fill owner/ownerId/ownerType on each row from its session (one query). */
export async function withSessionOwners<T extends SessionRef>(
  prisma: SessionOwnerClient,
  rows: T[],
): Promise<(T & SessionOwner)[]> {
  const owners = await loadSessionOwners(prisma, rows);
  return rows.map((r) => ({ ...r, ...ownerForRow(owners, r) }));
}

export async function withSessionOwner<T extends SessionRef>(
  prisma: SessionOwnerClient,
  row: T,
): Promise<T & SessionOwner> {
  return (await withSessionOwners(prisma, [row]))[0] as T & SessionOwner;
}

/** Owner filter on the principal id (an owner email is resolved first, see resolveOwnerFilter). */
export interface SessionOwnerFilter {
  ownerId?: string;
}

export function hasOwnerFilter(f: SessionOwnerFilter): boolean {
  return f.ownerId !== undefined;
}

/** Whether a session owner satisfies an ownerId filter (exact match). */
export function ownerMatches(o: SessionOwner, f: SessionOwnerFilter): boolean {
  if (f.ownerId !== undefined && o.ownerId !== f.ownerId) return false;
  return true;
}

/**
 * A where fragment for rows (tasks or documents) whose session, in the row's
 * own account, matches the owner filter. Resolved with one session query.
 * Matches nothing when no session qualifies.
 */
export async function sessionOwnerWhere(
  prisma: SessionOwnerClient,
  filter: SessionOwnerFilter,
  accountId?: string | null,
): Promise<
  | {
      OR: {
        accountId: string;
        session: { in: string[]; mode: "insensitive" };
      }[];
    }
  | { id: { in: never[] } }
> {
  const sessions = await prisma.session.findMany({
    where: {
      ...(filter.ownerId !== undefined ? { ownerId: filter.ownerId } : {}),
      ...(isAccountScoped(accountId) ? { accountId } : {}),
    },
    select: { accountId: true, slug: true },
  });
  const byAccount = new Map<string, string[]>();
  for (const s of sessions) {
    const list = byAccount.get(s.accountId);
    if (list) list.push(s.slug);
    else byAccount.set(s.accountId, [s.slug]);
  }
  // An empty OR is not a reliable "match nothing" inside AND; say it outright.
  if (byAccount.size === 0) return { id: { in: [] } };
  return {
    OR: [...byAccount].map(([accountId, slugs]) => ({
      accountId,
      session: { in: slugs, mode: "insensitive" as const },
    })),
  };
}

/**
 * ACM-8.6: tasks store no owner. Older plugins still send owner, ownerId and
 * ownerType on task writes; they are accepted and dropped here, never stored.
 */
export function dropOwnerInput<T extends object>(input: T): T {
  const { owner, ownerId, ownerType, ...rest } = input as Record<
    string,
    unknown
  >;
  return rest as T;
}

/** Documents expose only the principal (ownerId/ownerType) of their session. */
export async function withSessionPrincipals<T extends SessionRef>(
  prisma: SessionOwnerClient,
  rows: T[],
): Promise<(T & Pick<SessionOwner, "ownerId" | "ownerType">)[]> {
  const owners = await loadSessionOwners(prisma, rows);
  return rows.map((r) => {
    const { ownerId, ownerType } = ownerForRow(owners, r);
    return { ...r, ownerId, ownerType };
  });
}

export async function withSessionPrincipal<T extends SessionRef>(
  prisma: SessionOwnerClient,
  row: T,
): Promise<T & Pick<SessionOwner, "ownerId" | "ownerType">> {
  return (await withSessionPrincipals(prisma, [row]))[0] as T &
    Pick<SessionOwner, "ownerId" | "ownerType">;
}
