/**
 * task-store/src/lib/single-flight-cache.ts
 *
 * A short-lived in-memory cache with single-flight: concurrent calls for one
 * key share a single computation, and a successful result is reused for
 * `ttlMs`. Failures are never cached (the error reaches everyone waiting on
 * that computation, then the next call recomputes). Size is bounded: expired
 * entries are swept on insert, then the oldest entry is evicted. Callers own
 * the key and must include everything the result depends on.
 */

export interface SingleFlightCacheOptions {
  ttlMs: number;
  /** Most entries (in flight + settled) held at once; default 256. */
  maxEntries?: number;
  /** Clock in ms; injectable for tests. */
  now?: () => number;
}

interface Entry<T> {
  promise: Promise<T>;
  /** Set once the computation succeeded; in-flight entries have none. */
  expiresAt: number | null;
}

export class SingleFlightCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: SingleFlightCacheOptions) {
    this.ttlMs = options.ttlMs;
    this.maxEntries = options.maxEntries ?? 256;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && (hit.expiresAt === null || hit.expiresAt > this.now())) {
      return hit.promise;
    }
    if (hit) this.entries.delete(key);

    let promise: Promise<T>;
    try {
      promise = compute();
    } catch (err) {
      return Promise.reject(err);
    }
    const entry: Entry<T> = { promise, expiresAt: null };
    this.makeRoom();
    this.entries.set(key, entry);
    promise.then(
      () => {
        // Only stamp the entry that is still ours (it may have been evicted).
        if (this.entries.get(key) === entry) {
          entry.expiresAt = this.now() + this.ttlMs;
        }
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return promise;
  }

  private makeRoom(): void {
    const now = this.now();
    for (const [k, e] of this.entries) {
      if (e.expiresAt !== null && e.expiresAt <= now) this.entries.delete(k);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
