/**
 * Forward-compatible access to the per-user prefs Prisma delegate.
 *
 * The agent repo renames the Prisma model UserNotificationPrefs -> UserPrefs
 * (admin-user-timezone-4.1), and its consumer-compat check compiles this repo's
 * main against the renamed generated client. Routing every delegate access
 * through this one accessor lets main compile and run against both clients.
 */

/** Delegate name on the generated client before the model rename. */
export const LEGACY_PREFS_DELEGATE = "userNotificationPrefs";
/** Delegate name on the generated client after the model rename. */
export const PREFS_DELEGATE = "userPrefs";

/* eslint-disable @typescript-eslint/no-explicit-any -- structural on purpose:
   the row/arg types differ between the two generated clients. */
type DelegateMethod = (args?: any) => Promise<any>;

/** Structural slice of the prefs delegate; identical call shapes for both names. */
export interface PrefsDelegate {
  findMany: DelegateMethod;
  findFirst: DelegateMethod;
  create: DelegateMethod;
  updateMany: DelegateMethod;
  deleteMany: DelegateMethod;
  count: DelegateMethod;
  /** Prisma's runtime field map; used by `legacyEmailKey`. */
  fields: object;
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Return `prisma.userPrefs` when the generated client has it, else
 * `prisma.userNotificationPrefs`. Accepts any client shape so both generated
 * clients (and test fakes exposing either name) typecheck.
 */
export function prefsDelegate(prisma: unknown): PrefsDelegate {
  const client = prisma as Record<string, unknown>;
  return (client[PREFS_DELEGATE] ??
    client[LEGACY_PREFS_DELEGATE]) as PrefsDelegate;
}
