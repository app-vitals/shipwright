/**
 * Unit tests for readiness-catalogue.ts — pure logic, no I/O.
 */
import { describe, expect, test } from "bun:test";
import {
  type CheckResult,
  CRON_DATA_CHECK_IDS,
  CRON_JOINS_AT,
  computeCronLevels,
  computeLevel,
  READINESS_CATALOGUE,
  READINESS_CATALOGUE_VERSION,
  READINESS_OWNERS,
  type ReadinessCheck,
  type ReadinessLevel,
} from "./readiness-catalogue.ts";

const allPass = (): Record<string, CheckResult> =>
  Object.fromEntries(READINESS_CATALOGUE.map((c) => [c.id, "pass" as const]));

const firstAt = (level: number): ReadinessCheck => {
  const c = READINESS_CATALOGUE.find((x) => x.level === level);
  if (!c) throw new Error(`no check at level ${level}`);
  return c;
};

describe("READINESS_CATALOGUE shape", () => {
  test("is catalogue version 6", () => {
    expect(READINESS_CATALOGUE_VERSION).toBe(6);
  });

  test("has 45 checks, with per-level counts 5/9/14/8/9", () => {
    expect(READINESS_CATALOGUE).toHaveLength(45);
    const counts = [1, 2, 3, 4, 5].map(
      (n) => READINESS_CATALOGUE.filter((c) => c.level === n).length,
    );
    expect(counts).toEqual([5, 9, 14, 8, 9]);
  });

  test("each cron joins the ladder at its published level", () => {
    expect({ ...CRON_JOINS_AT }).toEqual({
      "docs-freshness": 1,
      "test-readiness": 1,
      "entropy-patrol": 1,
      "security-patrol": 2,
      environments: 2,
      "error-patrol": 3,
      "duplication-patrol": 5,
    });
  });

  test("no check sits below its owner's joins-at level", () => {
    for (const c of READINESS_CATALOGUE) {
      expect(c.level).toBeGreaterThanOrEqual(CRON_JOINS_AT[c.owner]);
    }
  });

  test("no owner is operator and owner-crons-running is gone", () => {
    expect(READINESS_OWNERS as readonly string[]).not.toContain("operator");
    expect(READINESS_OWNERS as readonly string[]).toContain("error-patrol");
    expect(READINESS_CATALOGUE.map((c) => c.id)).not.toContain(
      "owner-crons-running",
    );
    expect(
      READINESS_CATALOGUE.some((c) => (c.owner as string) === "operator"),
    ).toBe(false);
  });

  test("every cron has exactly one self-maintaining check at level 5", () => {
    for (const cron of READINESS_OWNERS) {
      const hits = READINESS_CATALOGUE.filter(
        (c) => c.id === `${cron}-self-maintaining`,
      );
      expect(hits).toHaveLength(1);
      expect(hits[0]?.level).toBe(5);
      expect(hits[0]?.owner).toBe(cron);
    }
  });

  test("every check has a level 1-5, non-empty id/title and one allowed owner", () => {
    for (const c of READINESS_CATALOGUE) {
      expect([1, 2, 3, 4, 5]).toContain(c.level);
      expect(c.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(c.title.length).toBeGreaterThan(0);
      expect(typeof c.owner).toBe("string");
      expect(READINESS_OWNERS as readonly string[]).toContain(c.owner);
    }
  });

  test("ids and titles are unique", () => {
    expect(new Set(READINESS_CATALOGUE.map((c) => c.id)).size).toBe(
      READINESS_CATALOGUE.length,
    );
    expect(new Set(READINESS_CATALOGUE.map((c) => c.title)).size).toBe(
      READINESS_CATALOGUE.length,
    );
  });

  test("is ordered by level", () => {
    const levels = READINESS_CATALOGUE.map((c) => c.level);
    expect(levels).toEqual([...levels].sort());
  });
});

describe("security checks added in catalogue version 3", () => {
  const NEW = ["security-contract-present", "sast-scan-ci"];
  const v2Catalogue = READINESS_CATALOGUE.filter((c) => !NEW.includes(c.id));

  test("both are level 3, owned by security-patrol", () => {
    for (const id of NEW) {
      const c = READINESS_CATALOGUE.find((x) => x.id === id);
      expect([c?.level, c?.owner]).toEqual([3, "security-patrol"]);
    }
  });

  test("a repo with both artifacts keeps its v2 level; without them it is one level lower", () => {
    // Levels 1-3 otherwise pass, a level 4 check fails: v2 level is 3.
    const base = { ...allPass(), [firstAt(4).id]: "fail" as CheckResult };
    expect(computeLevel(base, v2Catalogue)).toBe(3);
    expect(computeLevel(base)).toBe(3);
    for (const id of NEW)
      expect(computeLevel({ ...base, [id]: "fail" })).toBe(2);
    expect(
      computeLevel({
        ...base,
        ...Object.fromEntries(NEW.map((i) => [i, "fail"])),
      }),
    ).toBe(2);
  });
});

describe("patterns are optional (catalogue version 6)", () => {
  const REMOVED = [
    "patterns-declared",
    "pattern-gate-in-ci",
    "pattern-baselines-shrinking",
  ];

  test("no check scores a repo on having patterns", () => {
    const ids = READINESS_CATALOGUE.map((c) => c.id);
    for (const id of REMOVED) {
      expect(ids).not.toContain(id);
      expect(CRON_DATA_CHECK_IDS.has(id)).toBe(false);
    }
  });

  test("a failing result for a removed check does not change any level", () => {
    const results = {
      ...allPass(),
      ...Object.fromEntries(REMOVED.map((id) => [id, "fail" as CheckResult])),
    };
    expect(computeLevel(results)).toBe(5);
    expect(computeCronLevels(results)["entropy-patrol"]).toBe(5);
  });
});

describe("computeLevel", () => {
  test("all pass → 5", () => {
    expect(computeLevel(allPass())).toBe(5);
  });

  test("a Level 1 failure → 0", () => {
    expect(computeLevel({ ...allPass(), [firstAt(1).id]: "fail" })).toBe(0);
  });

  test("a failure at level N+1 caps the level at N", () => {
    for (const n of [1, 2, 3, 4] as const) {
      expect(computeLevel({ ...allPass(), [firstAt(n + 1).id]: "fail" })).toBe(
        n,
      );
    }
  });

  test("a failing lower level wins over passing higher levels", () => {
    expect(computeLevel({ ...allPass(), [firstAt(2).id]: "fail" })).toBe(1);
  });

  test("disabled counts as pass", () => {
    const r = allPass();
    for (const c of READINESS_CATALOGUE) if (c.level <= 3) r[c.id] = "disabled";
    expect(computeLevel(r)).toBe(5);
  });

  test("n/a counts as pass", () => {
    const r = allPass();
    for (const c of READINESS_CATALOGUE) if (c.level <= 3) r[c.id] = "n/a";
    expect(computeLevel(r)).toBe(5);
    expect(computeLevel({ ...r, [firstAt(4).id]: "fail" })).toBe(3);
  });

  test("missing results are not a pass", () => {
    const r = allPass();
    delete r[firstAt(3).id];
    expect(computeLevel(r)).toBe(2);
    expect(computeLevel({})).toBe(0);
  });
});

describe("computeCronLevels", () => {
  const owned = (cron: string, level?: number) =>
    READINESS_CATALOGUE.filter(
      (c) => c.owner === cron && (level === undefined || c.level === level),
    );

  test("all pass → every cron at 5", () => {
    for (const lvl of Object.values(computeCronLevels(allPass())))
      expect(lvl).toBe(5);
  });

  test("a failing check caps only its own cron", () => {
    const failing = owned("entropy-patrol", 3)[0] as ReadinessCheck;
    const levels = computeCronLevels({ ...allPass(), [failing.id]: "fail" });
    expect(levels["entropy-patrol"]).toBe(2);
    expect(levels["test-readiness"]).toBe(5);
  });

  test("missing results fail; n/a and disabled pass", () => {
    const r = allPass();
    const c3 = owned("test-readiness", 3)[0] as ReadinessCheck;
    delete r[c3.id];
    expect(computeCronLevels(r)["test-readiness"]).toBe(2);
    r[c3.id] = "n/a";
    expect(computeCronLevels(r)["test-readiness"]).toBe(5);
    r[c3.id] = "disabled";
    expect(computeCronLevels(r)["test-readiness"]).toBe(5);
  });

  test("not-yet cells pass automatically", () => {
    // Nothing for the late-joining crons passes below their joins-at level, yet
    // they are not held at 0 by cells that do not exist.
    const r = allPass();
    for (const c of READINESS_CATALOGUE)
      if (c.owner === "duplication-patrol") r[c.id] = "fail";
    expect(computeCronLevels(r)["duplication-patrol"]).toBe(4);
    const r2 = allPass();
    for (const c of owned("error-patrol", 3)) r2[c.id] = "fail";
    expect(computeCronLevels(r2)["error-patrol"]).toBe(2);
  });
});

describe("computeLevel equals the minimum per-cron level", () => {
  const sets: Record<string, Record<string, CheckResult>> = {};
  sets["all pass"] = allPass();
  sets.empty = {};
  sets["all n/a"] = Object.fromEntries(
    READINESS_CATALOGUE.map((c) => [c.id, "n/a" as const]),
  );
  sets["all disabled"] = Object.fromEntries(
    READINESS_CATALOGUE.map((c) => [c.id, "disabled" as const]),
  );
  sets["mixed n/a, disabled, pass"] = Object.fromEntries(
    READINESS_CATALOGUE.map((c, i) => [
      c.id,
      (["pass", "n/a", "disabled"] as const)[i % 3] as CheckResult,
    ]),
  );
  for (const cron of READINESS_OWNERS) {
    for (const lvl of [1, 2, 3, 4, 5] as ReadinessLevel[]) {
      const target = READINESS_CATALOGUE.find(
        (c) => c.owner === cron && c.level === lvl,
      );
      if (!target) continue;
      sets[`${cron} fails at ${lvl}`] = { ...allPass(), [target.id]: "fail" };
      sets[`${cron} missing at ${lvl}`] = (() => {
        const r = allPass();
        delete r[target.id];
        return r;
      })();
    }
  }
  sets["two crons fail at different levels"] = {
    ...allPass(),
    "linter-configured": "fail",
    "no-untriaged-error-2d": "fail",
  };

  for (const [name, results] of Object.entries(sets)) {
    test(name, () => {
      const min = Math.min(...Object.values(computeCronLevels(results)));
      expect(computeLevel(results)).toBe(min as 0 | ReadinessLevel);
    });
  }
});
