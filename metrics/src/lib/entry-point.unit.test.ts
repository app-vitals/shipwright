/**
 * metrics/src/lib/entry-point.unit.test.ts
 * Unit: the starting point of a task, and of a PR from its tasks.
 */

import { describe, expect, test } from "bun:test";
import { deriveEntryPoint, firstEntryPoint } from "./entry-point.ts";

describe("deriveEntryPoint()", () => {
  test("plan and spec document reads prd", () => {
    expect(deriveEntryPoint({ planDocumentId: "p", specDocumentId: "s" })).toBe(
      "prd",
    );
  });

  test("plan with no spec reads plan-session", () => {
    expect(
      deriveEntryPoint({ planDocumentId: "p", specDocumentId: null }),
    ).toBe("plan-session");
    expect(
      deriveEntryPoint({ planDocumentId: "p", originKind: "document" }),
    ).toBe("plan-session");
  });

  test("the plan wins over an origin kind", () => {
    expect(deriveEntryPoint({ planDocumentId: "p", originKind: "cron" })).toBe(
      "plan-session",
    );
  });

  test("origin kinds map to cron, skill and task", () => {
    expect(deriveEntryPoint({ originKind: "cron" })).toBe("cron");
    expect(deriveEntryPoint({ originKind: "skill" })).toBe("skill");
    expect(deriveEntryPoint({ originKind: "human" })).toBe("task");
  });

  test("no origin, or an unrecognised one, reads unknown", () => {
    expect(deriveEntryPoint({})).toBe("unknown");
    expect(deriveEntryPoint({ originKind: null })).toBe("unknown");
    expect(deriveEntryPoint({ originKind: "document" })).toBe("unknown");
    expect(deriveEntryPoint({ originKind: "bogus" })).toBe("unknown");
  });
});

describe("firstEntryPoint()", () => {
  test("the first task wins", () => {
    expect(
      firstEntryPoint([{ originKind: "cron" }, { originKind: "human" }]),
    ).toBe("cron");
  });

  test("no tasks reads unknown", () => {
    expect(firstEntryPoint([])).toBe("unknown");
  });
});
