/**
 * envelope.ts
 * Shared result envelope for read-only MCP tools, with a result size cap.
 */

/** Max size of the serialized-JSON envelope, in bytes (UTF-8). */
export const MAX_RESULT_BYTES = 100_000;

export interface Envelope<T = unknown> {
  data: T;
  filters: Record<string, unknown>;
  asOf: string;
  /** Total matching items upstream, when known. */
  total: number | null;
  /** Items in `data` (array length, else 1 / 0 for null). */
  returned: number;
  nextCursor: string | null;
  notes: string[];
  /** Present (true) only when the result was cut to fit the cap. */
  truncated?: true;
}

export interface EnvelopeInput<T> {
  data: T;
  filters?: Record<string, unknown>;
  asOf: string;
  total?: number | null;
  nextCursor?: string | null;
  notes?: string[];
}

const size = (v: unknown): number =>
  Buffer.byteLength(JSON.stringify(v), "utf8");

function count(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  return data === null || data === undefined ? 0 : 1;
}

export function buildEnvelope<T>(
  input: EnvelopeInput<T>,
  maxBytes: number = MAX_RESULT_BYTES,
): Envelope<T> {
  const env: Envelope<T> = {
    data: input.data,
    filters: input.filters ?? {},
    asOf: input.asOf,
    total: input.total ?? null,
    returned: count(input.data),
    nextCursor: input.nextCursor ?? null,
    notes: [...(input.notes ?? [])],
  };
  if (size(env) <= maxBytes) return env;

  env.truncated = true;
  if (Array.isArray(env.data)) {
    const original = env.data.length;
    const items = [...env.data];
    const note = () =>
      `Result truncated to fit ${maxBytes} bytes: returned ${items.length} of ${original} items.`;
    const apply = () => {
      env.data = items.slice() as T;
      env.returned = items.length;
      env.notes = [...(input.notes ?? []), note()];
    };
    apply();
    // Binary search for the largest prefix that fits.
    let lo = 0;
    let hi = items.length;
    const fits = (n: number) => {
      const probe = { ...env, data: items.slice(0, n), returned: n };
      probe.notes = [
        ...(input.notes ?? []),
        `Result truncated to fit ${maxBytes} bytes: returned ${n} of ${original} items.`,
      ];
      return size(probe) <= maxBytes;
    };
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    items.length = lo;
    apply();
  } else {
    env.notes = [
      ...(input.notes ?? []),
      `Result exceeds ${maxBytes} bytes and is not an array, so it could not be trimmed.`,
    ];
  }
  return env;
}
