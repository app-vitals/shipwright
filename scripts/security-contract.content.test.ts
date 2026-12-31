/**
 * scripts/security-contract.content.test.ts
 *
 * Keeps this repo's .shipwright/security.yml in step with its route modules:
 * `route_sources` lists exactly the files that register routes, and each one is
 * covered by a declared sweep test.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewAccessControl } from "../plugins/shipwright/scripts/security-access-control.ts";

const ROOT = join(import.meta.dir, "..");
const SERVICES = ["admin", "mcp-server", "metrics", "task-store"];
/** A route registered or mounted on an app; anchored so comments do not match. */
const REGISTERS_ROUTE =
  /^\s*(?:\w*app\.(?:get|post|put|patch|delete|all|on|route|openapi|doc)|registerWithAuthz)\(/im;

const review = reviewAccessControl(ROOT);

function filesRegisteringRoutes(): string[] {
  return SERVICES.flatMap((service) => [
    ...new Bun.Glob(`${service}/src/**/*.ts`).scanSync(ROOT),
  ])
    .filter((f) => !/\.(test|fixtures)\./.test(f))
    .filter((f) => REGISTERS_ROUTE.test(readFileSync(join(ROOT, f), "utf8")))
    .sort();
}

describe("repo security contract", () => {
  it("lists exactly the files that register routes in route_sources", () => {
    expect(review.contractStatus).toBe("valid");
    expect([...review.routeFiles].sort()).toEqual(filesRegisteringRoutes());
  });

  it("has a sweep test for every route module", () => {
    expect(review.findings.map((f) => f.file)).toEqual([]);
  });
});
