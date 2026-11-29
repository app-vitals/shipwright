/**
 * Fixtures for the owner-id backfill (ACM-3.1, ACM-8.1), shaped from live
 * distinct owner values (mostly no owner, a few GitHub noreply emails) with
 * the identities replaced by synthetic ones. No real data.
 */

export const MEMBER_ID = "cm0member000000000000001";
export const MEMBER2_ID = "cm0member000000000000002";
export const AGENT_ID = "cm0agent0000000000000001";

/** The fixture directory of principals the stub resolver knows, keyed by lowercase email. */
export const KNOWN_PRINCIPALS: Record<
  string,
  { id: string; type: "user" | "agent" }
> = {
  "dev.user@example.com": { id: MEMBER_ID, type: "user" },
  "second@example.com": { id: MEMBER2_ID, type: "user" },
};

export const NOREPLY_EMAIL = "12345678+octocat@users.noreply.github.com";

export interface OwnerFixtureRow {
  id: string;
  owner: string | null;
}

/** Session rows: mixed case, noreply, unknown email, null owner. */
export const SESSION_ROWS: OwnerFixtureRow[] = [
  { id: "sess-a", owner: "Dev.User@Example.com" },
  { id: "sess-b", owner: "dev.user@example.com" },
  { id: "sess-c", owner: "second@example.com" },
  { id: "sess-d", owner: NOREPLY_EMAIL },
  { id: "sess-e", owner: NOREPLY_EMAIL },
  { id: "sess-f", owner: "ghost@elsewhere.test" },
  { id: "sess-g", owner: null },
  { id: "sess-h", owner: null },
];
