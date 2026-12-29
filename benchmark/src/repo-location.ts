/**
 * Where to fetch a repository a case names: its own URL, unless
 * SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES (a JSON object of URL to location) sends
 * it elsewhere, such as to a local copy so that tests stay offline.
 */
export function repoLocation(
  url: string,
  overrides = process.env.SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES,
): string {
  if (!overrides) return url;
  let map: unknown;
  try {
    map = JSON.parse(overrides);
  } catch {
    map = null;
  }
  const valid =
    typeof map === "object" &&
    map !== null &&
    !Array.isArray(map) &&
    Object.values(map).every((v) => typeof v === "string" && v !== "");
  if (!valid)
    throw new Error(
      "SHIPWRIGHT_BENCHMARK_REPO_OVERRIDES must be a JSON object of URL to location",
    );
  const locations = map as Record<string, string>;
  return Object.hasOwn(locations, url) ? (locations[url] as string) : url;
}
