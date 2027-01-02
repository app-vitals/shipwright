import { describe, expect, it } from "bun:test";
import { catalog, excludedRoutes } from "./index.ts";

const REQUIRED_FAMILIES = [
  "operations-summary",
  "operations-trends",
  "features",
  "merged-prs",
  "coverage",
  "pr-outcomes",
  "system-crons",
  "readiness",
  "quality-status",
  "perfect-pr",
  "quality-stages",
  "quality-reviewers",
  "sibling-usefulness",
  "adherence",
  "back-to-the-plan",
  "block-episodes",
  "ci-results",
  "verification-checks",
  "gate-events",
  "review-pass-summary",
  "review-findings",
  "cron-runs",
  "run-cost-tokens-duration",
];

describe("metric catalog shape", () => {
  it("lists every required metric family", () => {
    const ids = new Set(catalog.map((e) => e.id));
    for (const id of REQUIRED_FAMILIES) expect(ids.has(id)).toBe(true);
  });

  it("lists category as a block-episodes bucket and marks it graphed", () => {
    const entry = catalog.find((e) => e.id === "block-episodes");
    expect(entry?.buckets).toContain("category");
    expect(entry?.graphed).toBe(true);
  });

  it("has unique kebab-case ids and unique upstream routes", () => {
    const ids = catalog.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    const routes = catalog.map((e) => `${e.upstream} ${e.route}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("gives every entry a meaning, unit, absolute route and typed fields", () => {
    for (const e of catalog) {
      expect(e.title.trim()).not.toBe("");
      expect(e.meaning.trim().length).toBeGreaterThan(20);
      expect(e.meaning).not.toContain("\n");
      expect(e.unit.trim()).not.toBe("");
      expect(["task-store", "metrics"]).toContain(e.upstream);
      expect(e.route.startsWith("/")).toBe(true);
      expect(Array.isArray(e.filters)).toBe(true);
      expect(Array.isArray(e.buckets)).toBe(true);
      expect(Array.isArray(e.dependencies)).toBe(true);
      expect(typeof e.graphed).toBe("boolean");
    }
  });

  it("has no duplicate filters within an entry", () => {
    for (const e of catalog) {
      expect(new Set(e.filters).size).toBe(e.filters.length);
    }
  });

  it("does not list a route as both catalogued and excluded", () => {
    const catalogued = new Set(catalog.map((e) => `${e.upstream} ${e.route}`));
    for (const x of excludedRoutes) {
      expect(catalogued.has(`${x.upstream} ${x.route}`)).toBe(false);
    }
  });

  it("gives every exclusion a reason", () => {
    for (const x of excludedRoutes)
      expect(x.because.trim().length).toBeGreaterThan(10);
  });
});
