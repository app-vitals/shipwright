/**
 * tools/identity.ts
 * Who is calling: a signed-in user (OAuth access token) or the service
 * identity (static service token: sees what an admin sees, has no email).
 */

import type { ToolContext } from "./registry.ts";

export type Identity =
  | { kind: "service" }
  | { kind: "user"; userId: string; email: string; admin: boolean };

export const OWNER_ME_REFUSED =
  'owner "me" needs a signed-in user; this connection uses the service token and has no email. Pass an explicit owner email instead.';

/** Resolve an `owner` filter: "me" becomes the signed-in email, or throws for a service identity. */
export function resolveOwner(
  ctx: Pick<ToolContext, "identity">,
  owner: string,
): string {
  if (owner !== "me") return owner;
  if (ctx.identity?.kind === "user") return ctx.identity.email;
  throw new Error(OWNER_ME_REFUSED);
}
