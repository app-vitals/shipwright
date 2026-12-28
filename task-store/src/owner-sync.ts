/**
 * Resolves an owner email to Session.ownerId/ownerType (ACM-8.1, ACM-5.2).
 *
 * The email is resolved through the admin principal lookup
 * (GET /principals/by-email, same base URL and key as the scope resolver). The
 * lookup is best effort: an error, timeout or missing configuration yields
 * "no match" and never fails the write. Callers must run it OUTSIDE any DB
 * transaction.
 */
import { isOwnerType, type OwnerType } from "./owner-types.ts";

export interface SessionPrincipal {
  id: string;
  type: OwnerType;
}

/** Resolves an email to a principal, null when unmatched; may throw on outage. */
export type PrincipalLookup = (
  email: string,
) => Promise<SessionPrincipal | null>;

export const PRINCIPAL_LOOKUP_TIMEOUT_MS = 3000;

export const normalizeEmail = (e: string): string => e.trim().toLowerCase();

export function createPrincipalLookup(
  baseUrl: string,
  apiKey: string,
  opts: { fetch?: typeof fetch; timeoutMs?: number } = {},
): PrincipalLookup {
  const base = baseUrl.replace(/\/+$/, "");
  const fetchFn = opts.fetch ?? fetch;
  return async (email) => {
    const res = await fetchFn(
      `${base}/principals/by-email?email=${encodeURIComponent(normalizeEmail(email))}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(
          opts.timeoutMs ?? PRINCIPAL_LOOKUP_TIMEOUT_MS,
        ),
      },
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`principal lookup failed: ${res.status}`);
    const body = (await res.json()) as { id?: unknown; type?: unknown };
    if (typeof body.id !== "string" || !isOwnerType(body.type)) {
      throw new Error("principal lookup returned a malformed response");
    }
    return { id: body.id, type: body.type };
  };
}

/** Lookup that never throws: errors, timeouts and no lookup all mean null. */
export async function lookupPrincipalSafe(
  email: string,
  lookup: PrincipalLookup | undefined,
  timeoutMs: number = PRINCIPAL_LOOKUP_TIMEOUT_MS,
): Promise<SessionPrincipal | null> {
  if (!lookup) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(normalizeEmail(email)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch (err) {
    console.warn(
      `[owner-sync] principal lookup failed, owner not resolved: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface SessionOwnerInput {
  owner?: string | null;
  ownerId?: string | null;
  ownerType?: OwnerType | null;
}

/** What is actually stored on a Session: the principal only (ACM-5.2). */
export interface SessionPrincipalFields {
  ownerId?: string | null;
  ownerType?: OwnerType | null;
}

/**
 * Fields to write for a session owner change. The email is input only (ACM-5.2:
 * it is not stored). Rules, in order: owner null clears the principal; an
 * explicit ownerId wins as given; otherwise an email is resolved through the
 * lookup and a match sets id and type. An unmatched email (or an outage) leaves
 * the current principal untouched, since the previous email is no longer there
 * to tell a changed owner from a repeated one. Keys left out of the result are
 * not written.
 */
export async function resolveSessionOwnerFields(
  patch: SessionOwnerInput,
  lookup: PrincipalLookup | undefined,
  timeoutMs?: number,
): Promise<SessionPrincipalFields> {
  if ("owner" in patch && patch.owner == null) {
    return { ownerId: null, ownerType: null };
  }
  const out: SessionPrincipalFields = {};
  if ("ownerId" in patch) {
    out.ownerId = patch.ownerId ?? null;
    // An explicit id never inherits the previous principal's type.
    out.ownerType = patch.ownerType ?? null;
    return out;
  }
  if ("ownerType" in patch) out.ownerType = patch.ownerType ?? null;
  if (typeof patch.owner === "string") {
    const p = await lookupPrincipalSafe(patch.owner, lookup, timeoutMs);
    if (p) {
      out.ownerId = p.id;
      out.ownerType = p.type;
    }
  }
  return out;
}

/**
 * ownerId no row ever has: an `?owner=<email>` filter whose email resolves to
 * no principal (or with no lookup configured) must match nothing.
 */
export const NO_MATCH_OWNER_ID = "";

/**
 * ACM-5.2: the owner email is not stored, so an `owner` filter is resolved to
 * a principal id and matched on ownerId. An explicit `ownerId` wins. Returns
 * the filter with `owner` removed.
 */
export async function resolveOwnerFilter<
  F extends { owner?: string; ownerId?: string },
>(
  filters: F,
  lookup: PrincipalLookup | undefined,
): Promise<Omit<F, "owner"> & { ownerId?: string }> {
  return (await resolveOwnerFilterWithStatus(filters, lookup)).filters;
}

/** Whether an `owner` email filter resolved to a principal. */
export type OwnerLookupStatus = "ok" | "unavailable";

/**
 * resolveOwnerFilter plus the lookup outcome. `ownerLookup` is undefined when
 * no `owner` filter was sent; otherwise "ok" when an explicit ownerId won or
 * the email resolved to a principal, and "unavailable" for no match, lookup
 * failure/timeout, or no lookup configured.
 */
export async function resolveOwnerFilterWithStatus<
  F extends { owner?: string; ownerId?: string },
>(
  filters: F,
  lookup: PrincipalLookup | undefined,
): Promise<{
  filters: Omit<F, "owner"> & { ownerId?: string };
  ownerLookup?: OwnerLookupStatus;
}> {
  if (filters.owner === undefined) return { filters };
  const { owner, ...rest } = filters;
  if (filters.ownerId !== undefined) {
    return { filters: rest, ownerLookup: "ok" };
  }
  const p = await lookupPrincipalSafe(owner, lookup);
  return {
    filters: { ...rest, ownerId: p?.id ?? NO_MATCH_OWNER_ID },
    ownerLookup: p ? "ok" : "unavailable",
  };
}
