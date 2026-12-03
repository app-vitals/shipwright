/**
 * task-store/src/lib/fields-projection.ts
 *
 * Shared `?fields=` projection for list endpoints (GET /tasks, GET /prs).
 * Generic over a per-resource spec so each list route declares only its field
 * catalogue:
 *
 *  - `stored`  — columns read from the database; selected at the query.
 *  - `derived` — computed (not columns); each lists the stored columns it needs,
 *                and is computed only when requested.
 *  - `always`  — emitted on every projected record (the id).
 *  - `sortFields` — the keyset-cursor columns. Always selected internally so the
 *                cursor can be built, and stripped from the output unless asked for.
 *
 * Without `?fields=` a route never calls into this module, so unprojected
 * responses stay byte-for-byte unchanged.
 */

import { BadRequestError } from "../errors.ts";

export interface FieldsSpec {
  readonly stored: readonly string[];
  /** Derived field name -> stored columns required to compute it. */
  readonly derived: Readonly<Record<string, readonly string[]>>;
  readonly always: readonly string[];
  readonly sortFields: readonly string[];
  /** Maximum `limit` accepted when a projection is requested. */
  readonly maxLimit: number;
}

export interface FieldsProjection {
  /** Requested fields in request order, deduplicated, excluding `always`. */
  readonly requested: readonly string[];
  /** Stored columns to select: requested + derived dependencies + always + sort fields. */
  readonly select: Readonly<Record<string, true>>;
  /** Requested derived fields (compute only these). */
  readonly derived: ReadonlySet<string>;
  /** The output key list: `always` followed by `requested`. */
  readonly output: readonly string[];
}

/**
 * Parse a comma-separated `fields` value against `spec`. Throws a 400
 * `BadRequestError` naming any unknown field (or an empty list).
 */
export function parseFields(raw: string, spec: FieldsSpec): FieldsProjection {
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) {
    throw new BadRequestError("fields must name at least one field");
  }
  const known = new Set<string>([
    ...spec.stored,
    ...Object.keys(spec.derived),
    ...spec.always,
  ]);
  const unknown = [...new Set(names.filter((n) => !known.has(n)))];
  if (unknown.length > 0) {
    throw new BadRequestError(
      `unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")} (accepted: ${[...known].sort().join(", ")})`,
    );
  }
  const alwaysSet = new Set(spec.always);
  const requested = [...new Set(names)].filter((n) => !alwaysSet.has(n));
  const derived = new Set(requested.filter((n) => n in spec.derived));
  const select: Record<string, true> = {};
  for (const f of [...spec.always, ...spec.sortFields]) select[f] = true;
  for (const f of requested) {
    if (derived.has(f)) {
      for (const dep of spec.derived[f] ?? []) select[dep] = true;
    } else {
      select[f] = true;
    }
  }
  return {
    requested,
    select,
    derived,
    output: [...spec.always, ...requested],
  };
}

/** Parse `fields` only when present; `undefined` means "no projection". */
export function parseFieldsParam(
  raw: string | undefined,
  spec: FieldsSpec,
): FieldsProjection | undefined {
  return raw === undefined ? undefined : parseFields(raw, spec);
}

/** 400 when a projected request asks for more than the projected maximum. */
export function assertProjectedLimit(
  limitRaw: string | undefined,
  spec: FieldsSpec,
): void {
  if (limitRaw === undefined) return;
  const limit = Number.parseInt(limitRaw, 10);
  if (Number.isFinite(limit) && limit > spec.maxLimit) {
    throw new BadRequestError(
      `limit must be at most ${spec.maxLimit} when fields is set (received ${limit})`,
    );
  }
}

/** Keep exactly the projection's output keys (strips internal cursor fields). */
export function projectRecord(
  record: object,
  projection: FieldsProjection,
): Record<string, unknown> {
  const src = record as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of projection.output) {
    if (key in src) out[key] = src[key];
  }
  return out;
}
