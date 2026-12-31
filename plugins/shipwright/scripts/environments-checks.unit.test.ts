import { describe, expect, it } from "bun:test";
import {
  ENV_CHECK_IDS,
  ENV_CHECKS,
  MET_CHECK_IDS,
} from "./environments-checks.ts";
import { ENV_GUIDANCE } from "./environments-guidance.ts";
import { READINESS_CATALOGUE } from "./readiness-catalogue.ts";
import { DETECTORS } from "./readiness-detectors.ts";

describe("environment check id map", () => {
  it("maps every environments check of the catalogue to one scan id, and back", () => {
    const scored = READINESS_CATALOGUE.filter(
      (c) =>
        c.owner === "environments" && c.id !== "environments-self-maintaining",
    ).map((c) => c.id);
    const mapped: string[] = ENV_CHECK_IDS.map(
      (id) => ENV_CHECKS[id].readinessId,
    );
    expect([...mapped].sort()).toEqual([...scored].sort());
    expect(new Set(mapped).size).toBe(7);
  });

  it("maps to ids that have a detector", () => {
    for (const id of ENV_CHECK_IDS)
      expect(DETECTORS[ENV_CHECKS[id].readinessId]).toBeFunction();
  });

  it("covers every check the patrol has guidance for", () => {
    expect(Object.keys(ENV_GUIDANCE).sort()).toEqual([...ENV_CHECK_IDS].sort());
  });

  it("accepts met for every check but lockfile and tool-versions", () => {
    expect(MET_CHECK_IDS).toEqual([
      "preview-environment",
      "structured-logging",
      "error-tracking",
      "tracing-metrics",
      "staged-canary",
    ]);
  });
});
