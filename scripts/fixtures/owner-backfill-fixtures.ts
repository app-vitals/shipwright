/**
 * Fixtures for the owner-id backfill (ACM-3.1), shaped from the live distinct
 * owner values (3,656 of 3,661 tasks had no owner, 5 carried a GitHub noreply
 * email) with the identities replaced by synthetic ones. No real data.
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

/** Task rows: mixed-case duplicates, a noreply email, an unknown email, many nulls. */
export const TASK_ROWS: OwnerFixtureRow[] = [
  { id: "t-1", owner: "Dev.User@Example.com" },
  { id: "t-2", owner: "dev.user@example.com" },
  { id: "t-3", owner: "second@example.com" },
  { id: "t-4", owner: NOREPLY_EMAIL },
  { id: "t-5", owner: NOREPLY_EMAIL },
  { id: "t-6", owner: "ghost@elsewhere.test" },
  { id: "t-7", owner: null },
  { id: "t-8", owner: null },
  { id: "t-9", owner: null },
];

export const SESSION_ROWS: OwnerFixtureRow[] = [
  { id: "sess-a", owner: "DEV.USER@example.com" },
  { id: "sess-b", owner: null },
  { id: "sess-c", owner: "ghost@elsewhere.test" },
];

export const DOCUMENT_ROWS: OwnerFixtureRow[] = [
  { id: "doc-a", owner: "second@example.com" },
  { id: "doc-b", owner: null },
  { id: "doc-c", owner: NOREPLY_EMAIL },
];
