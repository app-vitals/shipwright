/**
 * admin/src/coding/owner-display.ts
 *
 * ACM-3.3: the admin UI filters on, and displays, a work item's owner by
 * principal id (`ownerId`: AccountMember.id or Agent.id). Emails are resolved
 * through the platform principal lookup in one batch call per rendered page
 * (never per row); an id the lookup can't resolve renders as "unknown owner".
 */

export const UNKNOWN_OWNER = "unknown owner";

/** The slice of the platform PrincipalLookupService the admin UI uses. */
export interface PrincipalLookup {
  resolveMany(ids: string[]): Promise<{
    principals: { id: string; type: string; email: string | null }[];
    notFound: string[];
  }>;
  findIdByEmail(email: string): Promise<{ id: string } | null>;
}

/**
 * ownerId -> email for every distinct id, via ONE resolveMany call. Never
 * throws: a missing/failed lookup yields an empty map, so rows fall back to
 * "unknown owner" rather than 500ing the page.
 */
export async function resolveOwnerEmails(
  lookup: Pick<PrincipalLookup, "resolveMany"> | undefined,
  ids: (string | null | undefined)[],
): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (!lookup || unique.length === 0) return {};
  try {
    const { principals } = await lookup.resolveMany(unique);
    const out: Record<string, string> = {};
    for (const p of principals) if (p.email) out[p.id] = p.email;
    return out;
  } catch {
    return {};
  }
}

/** The signed-in user's principal id (their AccountMember.id), or null. */
export async function resolveUserId(
  lookup: Pick<PrincipalLookup, "findIdByEmail"> | undefined,
  email: string,
): Promise<string | null> {
  if (!lookup || !email.trim()) return null;
  try {
    return (await lookup.findIdByEmail(email))?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Plain-text owner for a row: the resolved email, "unknown owner" when the
 * row has an ownerId that didn't resolve, or (only for rows with no ownerId
 * at all) the legacy owner email; null when the row has no owner.
 */
export function ownerCellText(
  ownerId: string | null | undefined,
  legacyOwner: string | null | undefined,
  emails: Record<string, string>,
): string | null {
  if (ownerId) return emails[ownerId] ?? UNKNOWN_OWNER;
  return legacyOwner || null;
}

/**
 * Maps the `?owner=` URL param to an ownerId filter value. `all` and ids pass
 * through; a legacy bookmarked email is upgraded to its member id.
 */
export async function normalizeOwnerParam(
  lookup: Pick<PrincipalLookup, "findIdByEmail"> | undefined,
  param: string | undefined,
): Promise<string | undefined> {
  if (param === undefined) return undefined;
  const trimmed = param.trim();
  if (!trimmed.includes("@")) return param;
  return (await resolveUserId(lookup, trimmed)) ?? trimmed;
}
