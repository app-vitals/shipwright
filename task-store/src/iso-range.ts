/**
 * Range filters for ISO-string columns (task completedAt/mergedAt/startedAt,
 * PR mergedAt). Writers store either millisecond precision
 * (`...T00:00:00.000Z`, from `toISOString()`) or GitHub's second precision
 * (`...T00:00:00Z`). Lexically `Z` sorts after `.`, so a second-precision value
 * in the same second as an inclusive upper bound would be dropped by a plain
 * `lte`. This returns alternative filters (OR them) that also accept the
 * second-precision spelling of the bound's own second.
 */
export function isoStringRangeVariants(
  from: Date | null,
  to: Date | null,
): Array<{ gte?: string; lte?: string; equals?: string }> {
  const base = {
    ...(from ? { gte: from.toISOString() } : {}),
    ...(to ? { lte: to.toISOString() } : {}),
  };
  if (!to) return [base];
  const floored = new Date(Math.floor(to.getTime() / 1000) * 1000);
  // Second-precision value at the bound's own second is <= the bound, but
  // would sort after it lexically.
  if (from && floored < from) return [base];
  return [
    base,
    {
      ...(from ? { gte: from.toISOString() } : {}),
      equals: `${floored.toISOString().slice(0, 19)}Z`,
    },
  ];
}
