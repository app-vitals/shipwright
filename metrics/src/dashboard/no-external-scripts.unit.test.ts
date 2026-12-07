/**
 * Content test: no dashboard shell or source file loads a script from an
 * external host — Chart.js is served locally from the pinned package.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderDashboardPage } from "./dashboard-page.ts";

const EXTERNAL_SCRIPT = /<script[^>]+src=["']https?:\/\//i;

describe("dashboard shells load no external scripts", () => {
  test("index.html", () => {
    const html = readFileSync(join(import.meta.dir, "index.html"), "utf8");
    expect(html).not.toMatch(EXTERNAL_SCRIPT);
    expect(html).not.toContain("jsdelivr");
  });

  test("dashboard-page.ts source", () => {
    const src = readFileSync(
      join(import.meta.dir, "dashboard-page.ts"),
      "utf8",
    );
    expect(src).not.toContain("jsdelivr");
  });

  for (const basePath of ["", "/metrics", "/public"]) {
    test(`rendered page (base "${basePath}") references the local chart.js`, () => {
      const html = renderDashboardPage({
        userName: "T",
        isOwner: true,
        audience: "member",
        basePath,
      });
      expect(html).not.toMatch(EXTERNAL_SCRIPT);
      expect(html).toContain(`src="${basePath}/dashboard/chart.js"`);
    });
  }
});
