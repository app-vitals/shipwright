/**
 * plugins/shipwright/scripts/system-cron-text.unit.test.ts
 * Unit tests for the system-cron docs catalogue (SCU-2.1).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { sentenceCount } from "../../../scripts/docs-drift-checker.ts";
import {
  CRON_JOINS_AT,
  READINESS_OWNERS,
  type ReadinessLevel,
} from "./readiness-catalogue.ts";
import {
  SYSTEM_CRON_DOCS,
  SYSTEM_CRON_LEVEL_DOCS,
  SYSTEM_CRONS_DOCS_URL,
  systemCronDocs,
} from "./system-cron-text.ts";

const LEVELS: readonly ReadinessLevel[] = [1, 2, 3, 4, 5];

// admin's tsconfig rootDir excludes task-store/, so read the seed ids from source.
function defaultSystemCronIds(): string[] {
  const src = readFileSync(
    new URL("../../../task-store/src/system-cron-service.ts", import.meta.url),
    "utf8",
  );
  const block = src.slice(src.indexOf("export const DEFAULT_SYSTEM_CRONS"));
  return [...block.matchAll(/^ {4}id: "([^"]+)",$/gm)].map(
    (m) => m[1] as string,
  );
}

describe("system-cron docs catalogue", () => {
  it("finds the 8 default ids in the task-store source", () => {
    expect(defaultSystemCronIds()).toHaveLength(8);
  });

  it("has keys equal to the default system cron ids", () => {
    expect(Object.keys(SYSTEM_CRON_DOCS).sort()).toEqual(
      defaultSystemCronIds().sort(),
    );
  });

  it("looks up an entry with a summary and docsAnchor equal to the id", () => {
    const doc = systemCronDocs("entropy-patrol");
    expect(doc?.docsAnchor).toBe("entropy-patrol");
    expect(doc?.summary.length).toBeGreaterThan(10);
  });

  it("returns undefined for an unknown id (incl. prototype keys)", () => {
    expect(systemCronDocs("dep-audit")).toBeUndefined();
    expect(systemCronDocs("constructor")).toBeUndefined();
  });

  it("defines the base URL once; links are base + #anchor", () => {
    expect(SYSTEM_CRONS_DOCS_URL).toBe(
      "https://shipwrightharness.com/docs/system-crons/",
    );
    for (const [id, doc] of Object.entries(SYSTEM_CRON_DOCS)) {
      expect(doc.docsAnchor).toBe(id);
      expect(`${SYSTEM_CRONS_DOCS_URL}#${doc.docsAnchor}`).toBe(
        `https://shipwrightharness.com/docs/system-crons/#${id}`,
      );
    }
  });
});

describe("per-level cron descriptions", () => {
  it("covers every owning cron at every level 1 to 5", () => {
    expect(Object.keys(SYSTEM_CRON_LEVEL_DOCS).sort()).toEqual(
      [...READINESS_OWNERS].sort(),
    );
    for (const cron of READINESS_OWNERS) {
      for (const level of LEVELS) {
        expect(
          SYSTEM_CRON_LEVEL_DOCS[cron][level].description.length,
        ).toBeGreaterThan(10);
      }
    }
  });

  it("marks exactly the cells below CRON_JOINS_AT as not-yet", () => {
    for (const cron of READINESS_OWNERS) {
      for (const level of LEVELS) {
        expect(SYSTEM_CRON_LEVEL_DOCS[cron][level].notYet).toBe(
          level < CRON_JOINS_AT[cron],
        );
      }
    }
  });

  it("keeps every description to at most two sentences", () => {
    for (const cron of READINESS_OWNERS) {
      for (const level of LEVELS) {
        const { description } = SYSTEM_CRON_LEVEL_DOCS[cron][level];
        expect(sentenceCount(description)).toBeGreaterThanOrEqual(1);
        expect(sentenceCount(description)).toBeLessThanOrEqual(2);
      }
    }
  });

  it("uses the <cron-id>-level-<n> anchor format", () => {
    for (const cron of READINESS_OWNERS) {
      for (const level of LEVELS) {
        expect(SYSTEM_CRON_LEVEL_DOCS[cron][level].docsAnchor).toBe(
          `${cron}-level-${level}`,
        );
      }
    }
  });
});
