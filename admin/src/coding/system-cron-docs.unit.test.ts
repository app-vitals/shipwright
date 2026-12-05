/**
 * admin/src/coding/system-cron-docs.unit.test.ts
 * Unit tests for the system-cron docs catalogue (SCU-2.1).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SYSTEM_CRON_DOCS,
  SYSTEM_CRONS_DOCS_URL,
  systemCronDocs,
} from "./system-cron-docs.ts";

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
  it("finds the 9 default ids in the task-store source", () => {
    expect(defaultSystemCronIds()).toHaveLength(9);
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
