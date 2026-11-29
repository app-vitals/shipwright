/**
 * Keeps Session.ownerId/ownerType in step with the owner email (ACM-8.1).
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
      `[owner-sync] principal lookup failed, leaving ownerId null: ${err instanceof Error ? err.message : String(err)}`,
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

/**
 * Fields to write for a session owner change. Rules, in order: owner null
 * clears all three; an explicit ownerId wins as given; a changed email
 * (case-insensitive) takes the looked-up principal or clears id and type; an
 * unchanged email leaves the current id and type untouched. Keys left out of
 * the result are not written.
 */
export async function resolveSessionOwnerFields(
  current: { owner: string | null },
  patch: SessionOwnerInput,
  lookup: PrincipalLookup | undefined,
  timeoutMs?: number,
): Promise<SessionOwnerInput> {
  if ("owner" in patch && patch.owner == null) {
    return { owner: null, ownerId: null, ownerType: null };
  }
  const out: SessionOwnerInput = {};
  if ("owner" in patch) out.owner = patch.owner;
  if ("ownerId" in patch) {
    out.ownerId = patch.ownerId ?? null;
    // An explicit id never inherits the previous principal's type.
    out.ownerType = patch.ownerType ?? null;
    return out;
  }
  if ("ownerType" in patch) out.ownerType = patch.ownerType ?? null;
  if (typeof patch.owner === "string") {
    const same =
      current.owner !== null &&
      normalizeEmail(current.owner) === normalizeEmail(patch.owner);
    if (!same) {
      const p = await lookupPrincipalSafe(patch.owner, lookup, timeoutMs);
      out.ownerId = p?.id ?? null;
      out.ownerType = p?.type ?? null;
    }
  }
  return out;
}
