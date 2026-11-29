/**
 * Principal kinds for `ownerType` (ACM-3.1) on Task, Session and PlanDocument.
 * `user` ownerIds are AccountMember.id, `agent` ownerIds are Agent.id. The
 * columns stay plain strings (no enum, no migration to extend); writes validate
 * against this list.
 */
import { BadRequestError } from "./errors.ts";

export const OWNER_TYPES = ["user", "agent"] as const;

export type OwnerType = (typeof OWNER_TYPES)[number];

export function isOwnerType(value: unknown): value is OwnerType {
  return (
    typeof value === "string" &&
    (OWNER_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Reads an optional `ownerType` from a request body: undefined when absent,
 * null when explicitly null, else one of OWNER_TYPES (anything else is a 400).
 */
export function optOwnerType(
  body: Record<string, unknown>,
): OwnerType | null | undefined {
  if (!("ownerType" in body) || body.ownerType === undefined) return undefined;
  if (body.ownerType === null) return null;
  if (!isOwnerType(body.ownerType)) {
    throw new BadRequestError(
      `invalid ownerType: '${String(body.ownerType)}' (accepted: ${OWNER_TYPES.join(", ")})`,
    );
  }
  return body.ownerType;
}
