/**
 * admin/src/coding/http-url.ts
 * The one rule for turning a stored URL into an href: only http and https
 * values become links. Every page that links a task's or document's stored
 * prUrl goes through this.
 */

export function httpUrl(value: string | null | undefined): string | null {
  return value && /^https?:\/\//i.test(value) ? value : null;
}
