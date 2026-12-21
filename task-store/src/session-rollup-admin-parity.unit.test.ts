/**
 * Runtime parity: the session rollup's `totalHours` / `distinctLayers` must
 * equal the numbers the admin session detail page shows ("Est. Hours" and
 * "Layers" stat cards), and the `latest=true` verification-check reduction
 * must equal admin's mostRecentVerificationChecksByCheckName(). Admin cannot
 * import task-store, so this test is the guard that keeps the two in step.
 */

import { describe, expect, it } from "bun:test";
import type { VerificationCheckItem } from "@shipwright/admin/coding/admin-ui-verification-cards";
import { mostRecentVerificationChecksByCheckName } from "@shipwright/admin/coding/admin-ui-verification-cards";
import { renderSessionDetailPage } from "@shipwright/admin/coding/admin-ui-work-item-pages";
import { FixedClock } from "./clock.ts";
import { computeSessionRollup } from "./session-rollup.ts";
import { latestPerCheckName } from "./verification-check-service.ts";

const clock = FixedClock(new Date("2026-09-11T00:00:00.000Z"));

function statValue(html: string, label: string): string {
  const re = new RegExp(
    `font-size:24px[^>]*>([^<]*)</div>\\s*<div[^>]*>${label.replace(".", "\\.")}`,
  );
  const m = re.exec(html);
  if (!m) throw new Error(`stat card ${label} not found`);
  return (m[1] as string).trim();
}

type Fixture = { id: string; hours?: number | null; layer?: string | null };

const FIXTURES: Record<string, Fixture[]> = {
  empty: [],
  "mixed null hours and layers": [
    { id: "t1", hours: 1.5, layer: "api" },
    { id: "t2", hours: null, layer: "api" },
    { id: "t3", layer: "" },
    { id: "t4", hours: 2.25, layer: null },
    { id: "t5", hours: 0.5, layer: "ui" },
  ],
  "no hours, no layers": [{ id: "t1" }, { id: "t2", layer: "" }],
};

describe("session rollup totals match the admin session page", () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    it(name, () => {
      const tasks = fixture.map((f) => ({
        title: f.id,
        status: "pending",
        ...f,
        createdAt: "2026-09-01T00:00:00.000Z",
        updatedAt: "2026-09-01T00:00:00.000Z",
      }));
      const rollup = computeSessionRollup(tasks, new Set(), clock);
      const html = renderSessionDetailPage("s", tasks, "user");
      expect(String(rollup.totalHours)).toBe(statValue(html, "Est. Hours"));
      expect(String(rollup.distinctLayers)).toBe(statValue(html, "Layers"));
    });
  }
});

describe("latestPerCheckName matches admin mostRecentVerificationChecksByCheckName", () => {
  const check = (
    id: string,
    checkName: string,
    at: string,
  ): VerificationCheckItem => ({
    id,
    taskId: "t",
    prRecordId: null,
    repo: "o/r",
    checkName,
    status: "ran_passed",
    reasonCategory: null,
    learnedFromCategory: null,
    durationMs: null,
    at,
    createdAt: at,
  });
  it("picks max at per name, ties keep the first, sorted by localeCompare", () => {
    const rows = [
      check("1", "unit", "2026-09-01T00:00:00.000Z"),
      check("2", "lint", "2026-09-02T00:00:00.000Z"),
      check("3", "unit", "2026-09-03T00:00:00.000Z"),
      check("4", "Typecheck", "2026-09-01T00:00:00.000Z"),
      check("5", "Typecheck", "2026-09-01T00:00:00Z"),
      check("6", "lint", "2026-09-01T00:00:00.000Z"),
    ];
    const admin = mostRecentVerificationChecksByCheckName(rows);
    expect(latestPerCheckName(rows)).toEqual(admin);
    expect(admin.map((c) => c.id)).toEqual(["2", "4", "3"]);
  });
});
