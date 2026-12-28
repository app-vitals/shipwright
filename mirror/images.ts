/**
 * Helpers for the third-party image mirror (mirror/images.json ->
 * ghcr.io/app-vitals/mirror/<upstream path>). Used by mirror/sync.ts, which the
 * mirror-images workflow runs via bun.
 */

export const MIRROR_PREFIX = "ghcr.io/app-vitals/mirror";
const SOURCE_REGISTRY = "docker.io/";
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PATH_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

export type MirrorEntry = { source: string; tag: string; digest: string };

/** docker.io/library/node + 26-slim -> ghcr.io/app-vitals/mirror/library/node:26-slim */
export function destinationFor(entry: MirrorEntry): string {
  if (!entry.source.startsWith(SOURCE_REGISTRY)) {
    throw new Error(`source must be docker.io-qualified: ${entry.source}`);
  }
  const path = entry.source.slice(SOURCE_REGISTRY.length);
  if (!PATH_RE.test(path)) throw new Error(`invalid source path: ${entry.source}`);
  return `${MIRROR_PREFIX}/${path}:${entry.tag}`;
}

/** Same repository as destinationFor but addressed by digest, so no tag is created or moved. */
export function digestDestinationFor(entry: MirrorEntry): string {
  return `${destinationFor(entry).replace(/:[^:/]+$/, "")}@${entry.digest}`;
}

/**
 * Entries in `head` whose (source, tag) is new or whose digest differs from
 * `base`. PR mode copies only these, so unchanged entries are never touched.
 */
export function changedEntries(base: MirrorEntry[], head: MirrorEntry[]): MirrorEntry[] {
  const baseDigests = new Map(base.map((e) => [destinationFor(e), e.digest]));
  return head.filter((e) => baseDigests.get(destinationFor(e)) !== e.digest);
}

/**
 * What sync.ts copies. Without a PR head manifest: every base entry, to its live
 * tag. With one (PR mode): only head entries that are new or changed against
 * base, by digest, so no live tag moves.
 */
export function syncPlan(
  base: MirrorEntry[],
  head?: MirrorEntry[],
): { entries: MirrorEntry[]; digestOnly: boolean } {
  return head ? { entries: changedEntries(base, head), digestOnly: true } : { entries: base, digestOnly: false };
}

export function parseManifest(raw: unknown): MirrorEntry[] {
  const images = (raw as { images?: unknown } | null)?.images;
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error("manifest must have a non-empty `images` array");
  }
  const seen = new Set<string>();
  return images.map((item, i) => {
    const { source, tag, digest } = (item ?? {}) as Record<string, unknown>;
    if (typeof source !== "string" || typeof tag !== "string" || typeof digest !== "string") {
      throw new Error(`images[${i}]: source, tag and digest must be strings`);
    }
    const entry = { source, tag, digest };
    if (!TAG_RE.test(tag)) throw new Error(`images[${i}]: invalid tag`);
    if (!DIGEST_RE.test(digest)) throw new Error(`images[${i}]: invalid sha256 digest`);
    const dest = destinationFor(entry); // validates source
    if (seen.has(dest)) throw new Error(`images[${i}]: duplicate ${dest}`);
    seen.add(dest);
    return entry;
  });
}

/** 429 and 5xx responses (or the registry's toomanyrequests error) are worth retrying. */
export function isRetryable(output: string): boolean {
  return /\b(429|5\d\d)\b|toomanyrequests|too many requests/i.test(output);
}

export function backoffMs(attempt: number): number {
  return Math.min(2000 * 2 ** attempt, 60000);
}

export type CopyResult = { ok: boolean; output: string };

export async function copyWithRetry(
  run: () => Promise<CopyResult>,
  opts: { attempts?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const attempts = opts.attempts ?? 6;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const res = await run();
    if (res.ok) return;
    if (!isRetryable(res.output) || attempt + 1 >= attempts) {
      throw new Error(`copy failed after ${attempt + 1} attempt(s): ${res.output.trim()}`);
    }
    await sleep(backoffMs(attempt));
  }
}

export type CraneRunner = (...args: string[]) => Promise<CopyResult>;

/**
 * Copies each entry by digest (`source@digest`) to its GHCR destination, then
 * checks `crane digest` on the destination matches. Returns the destinations
 * that failed; an empty array means every image mirrored with its digest intact.
 */
export async function syncAll(
  entries: MirrorEntry[],
  crane: CraneRunner,
  opts: {
    sleep?: (ms: number) => Promise<void>;
    log?: (msg: string) => void;
    error?: (msg: string) => void;
    /** Copy to `repo@digest` instead of `repo:tag`, leaving the live tag untouched. */
    digestOnly?: boolean;
  } = {},
): Promise<string[]> {
  const log = opts.log ?? console.log;
  const error = opts.error ?? console.error;
  const retry = { sleep: opts.sleep };
  const failures: string[] = [];
  for (const entry of entries) {
    const dest = opts.digestOnly ? digestDestinationFor(entry) : destinationFor(entry);
    try {
      await copyWithRetry(() => crane("copy", `${entry.source}@${entry.digest}`, dest), retry);
      let got = "";
      await copyWithRetry(async () => {
        const r = await crane("digest", dest);
        got = r.output.trim();
        return r;
      }, retry);
      if (got !== entry.digest) throw new Error(`digest mismatch: expected ${entry.digest}, got ${got}`);
      log(`ok   ${dest} ${got}`);
    } catch (e) {
      failures.push(dest);
      error(`FAIL ${dest}: ${(e as Error).message}`);
    }
  }
  return failures;
}
