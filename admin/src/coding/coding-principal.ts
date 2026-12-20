/**
 * admin/src/coding/coding-principal.ts
 *
 * `CodingPrincipal` is the caller identity the coding extension's handlers
 * decide on. It is built in one place from the loose Hono context variables
 * the platform auth middleware sets (`isAdmin`, `scope`, `callerEmail`,
 * `ownedAccountId`), mirroring task-store's `Principal`
 * (task-store/src/access-policy.ts). Additive: handlers still read the raw
 * variables and migrate to this type incrementally.
 */

import type { AdminAuthEnv } from "@app-vitals/agent-admin/auth";

type Vars = AdminAuthEnv["Variables"];

export interface CodingPrincipal {
  /** True only for an admin bearer or an admin session. Fails closed. */
  isAdmin: boolean;
  /** Bearer scope (admin, agent, platform-read, platform-ops); null for session cookies. */
  scope: NonNullable<Vars["scope"]> | null;
  /** Lowercased session email; null for bearer callers. */
  callerEmail: string | null;
  /** Account the caller owns (owner session); null otherwise. */
  accountId: string | null;
}

/** The slice of a Hono Context the builder reads. */
export interface PrincipalContext {
  get(key: string): unknown;
}

/** Builds the CodingPrincipal from the auth middleware's context variables. */
export function codingPrincipalFromContext(
  c: PrincipalContext,
): CodingPrincipal {
  const scope = c.get("scope") as Vars["scope"];
  const email = c.get("callerEmail");
  const accountId = c.get("ownedAccountId");
  return {
    isAdmin: c.get("isAdmin") === true,
    scope: scope ?? null,
    callerEmail: typeof email === "string" ? email : null,
    accountId: typeof accountId === "string" ? accountId : null,
  };
}
