/**
 * lib/owner-role-policy.ts
 * The owner-role rules for the metrics dashboard and API. Pure: the route
 * layer looks the principal up and shapes the response.
 */

import type { PrincipalRecord } from "./accounts-client.ts";

type Principal = PrincipalRecord | null | undefined;

/**
 * Whether the dashboard viewer gets the admin audience: a platform admin
 * (session isAdmin claim) or an owner.
 */
export function isAdminAudience(
  isPlatformAdmin: boolean,
  principal: Principal,
): boolean {
  return isPlatformAdmin || principal?.role === "owner";
}

/**
 * Dashboard page under METRICS_REQUIRE_OWNER_ROLE: deny a resolved non-owner.
 * With no principal there is nothing to deny here; the page handler has
 * already refused an unknown user.
 */
export function isDeniedOwnerGatedPage(principal: Principal): boolean {
  return !!principal && principal.role !== "owner";
}

/**
 * API session auth under METRICS_REQUIRE_OWNER_ROLE: only an owner passes, so
 * an unknown principal is refused.
 */
export function mayUseOwnerGatedApi(principal: Principal): boolean {
  return principal?.role === "owner";
}
