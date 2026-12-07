/**
 * admin/e2e/real/config.ts
 *
 * Constants shared by the real-services harness, the seed, the cookie helper
 * and the specs. Everything here is test-only: the secrets sign cookies for a
 * throwaway stack on localhost and protect nothing.
 */

export const ADMIN_PORT = Number(process.env.E2E_REAL_ADMIN_PORT ?? 3492);
export const TASK_STORE_PORT = Number(
  process.env.E2E_REAL_TASK_STORE_PORT ?? 3493,
);
export const ADMIN_URL = `http://localhost:${ADMIN_PORT}`;
export const TASK_STORE_URL = `http://localhost:${TASK_STORE_PORT}`;

export const SESSION_SECRET = "e2e-real-session-secret-32chars!!";
export const SESSION_COOKIE = "admin_session";
/** Bearer token the admin app uses against the task store (seeded at boot). */
export const TASK_STORE_ADMIN_TOKEN = "e2e-real-task-store-admin-token";
/** 64-char hex AES key for stored secrets (SHIPWRIGHT_ENCRYPTION_KEY). */
export const ENCRYPTION_KEY = "0".repeat(64);

/** Self-serve flag value: off matches production; "enabled" turns it on. */
export type SelfServe = "off" | "enabled";
export function selfServeFromEnv(): SelfServe {
  return process.env.E2E_REAL_SELF_SERVE === "enabled" ? "enabled" : "off";
}

/** Postgres URLs for the two temporary databases (set by CI / the task). */
export function databaseUrls(): { admin: string; taskStore: string } {
  const admin = process.env.E2E_REAL_DATABASE_URL_ADMIN;
  const taskStore = process.env.E2E_REAL_DATABASE_URL_TASK_STORE;
  if (!admin || !taskStore) {
    throw new Error(
      "E2E_REAL_DATABASE_URL_ADMIN and E2E_REAL_DATABASE_URL_TASK_STORE must point at migrated, empty Postgres databases (see docs/testing.md)",
    );
  }
  return { admin, taskStore };
}

// ─── Seeded identities ────────────────────────────────────────────────────────

export const ACCOUNT_A = "e2e-account-a";
export const ACCOUNT_B = "e2e-account-b";

/**
 * Task-store URL for an admin-token read that names its account explicitly
 * (`?accountId=`). Pass `"all"` to read every account on purpose, as the
 * hijack checks do; it sends no account.
 */
export function taskStoreUrlFor(
  path: string,
  accountId: string | "all",
): string {
  if (accountId === "all") return `${TASK_STORE_URL}${path}`;
  const sep = path.includes("?") ? "&" : "?";
  return `${TASK_STORE_URL}${path}${sep}accountId=${encodeURIComponent(accountId)}`;
}

export const USERS = {
  /** Platform admin: on the admin allowlist, no account membership. */
  admin: { userId: "e2e-sub-admin", email: "platform-admin@e2e.test" },
  /** Owner of account A. */
  owner: { userId: "e2e-sub-owner", email: "owner-a@e2e.test" },
  /** Member of account A, on agent A1 only. */
  member: { userId: "e2e-sub-member", email: "member-a@e2e.test" },
  /** Member of account A, on agent A3 only (an agent with no repos). */
  memberNoRepos: {
    userId: "e2e-sub-member-norepos",
    email: "member-norepos@e2e.test",
  },
  /** Owner of account B. */
  otherOwner: { userId: "e2e-sub-owner-b", email: "owner-b@e2e.test" },
} as const;

/** Repos of the seeded agents; the member's agent covers only REPOS.memberA. */
export const REPOS = {
  memberA: "e2e-org/alpha",
  accountAOnly: "e2e-org/beta",
  accountB: "e2e-org/gamma",
} as const;

/** Titles of the seeded rows, for asserting what a page shows or hides. */
export const TITLES = {
  taskInMemberRepo: "E2E task in member repo",
  taskOutsideMemberRepo: "E2E task outside member repo",
  taskOtherAccount: "E2E task in other account",
} as const;

/** Titles of the seeded work-queue items (one per repo-bearing agent). */
export const QUEUE_TITLES = {
  memberRepo: "E2E queued item in member repo",
  accountAOnly: "E2E queued item in account A only repo",
  otherAccount: "E2E queued item in other account",
} as const;
