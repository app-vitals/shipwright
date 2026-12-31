/**
 * admin/src/coding/adherence-patch-path.unit.test.ts
 * Patch steps are scored by the path the run took (review, CI, both, none),
 * derived from stated lines and the PR events of the run window.
 */

import { describe, expect, it } from "bun:test";
import {
  buildRunAdherence,
  type CronRunRow,
  PATCH_REQUIRED_STEPS,
  type SkillUsageRow,
  type StoredProof,
} from "./adherence.ts";
import type { AdherenceFactPrRunFacts } from "./task-store-fetchers.ts";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000);
const iso = (min: number) => at(min).toISOString();

const agents = (invocations: number): SkillUsageRow[] =>
  invocations === 0
    ? []
    : [{ kind: "agent", name: "general-purpose", invocations }];

type Write = NonNullable<AdherenceFactPrRunFacts["lifecycleEvents"]>[number];
const patch = (o: Partial<Write> = {}, min = 5): Write => ({
  method: "patch",
  at: iso(min),
  claimPhase: null,
  commitChanged: false,
  ciFailureChanged: false,
  ...o,
});

interface Scenario {
  dispatches?: number;
  stated?: string[];
  writes?: Write[];
  resolved?: number[];
  cutOff?: boolean;
}

function score(o: Scenario) {
  const row: CronRunRow = {
    id: "p1",
    itemId: "o/r#5",
    contextFingerprint: null,
    skillUsage: agents(o.dispatches ?? 0),
    ...(o.cutOff ? { cutOff: true } : {}),
  };
  const stored: StoredProof = {
    patch: [
      {
        ids: ["p1"],
        stepsRan: (o.stated ?? []).map((step) => ({ step, result: "done" })),
        dispatches: o.dispatches ?? 0,
        cutOff: o.cutOff ?? false,
        windows: [{ startedAt: at(0), endedAt: o.cutOff ? null : at(10) }],
        facts: {
          ...(o.writes ? { lifecycleEvents: o.writes } : {}),
          ...(o.resolved
            ? { resolvedFindings: o.resolved.map((m) => ({ at: iso(m) })) }
            : {}),
        },
      },
    ],
  };
  const run = buildRunAdherence(
    PATCH_REQUIRED_STEPS,
    row,
    row.skillUsage,
    undefined,
    "patch",
    undefined,
    undefined,
    stored,
  );
  const status = (n: string) =>
    run.steps.find((s) => s.stepNumber === n)?.status;
  return {
    run,
    "5b": status("5b"),
    "6c": status("6c"),
    "4c.5": status("4c.5"),
  };
}

const pushed = patch({ commitChanged: true });
const ciPatch = patch({ ciFailureChanged: true });
const ciPush = patch({ commitChanged: true, ciFailureChanged: true });

describe("patch path: none known", () => {
  it("scores no dispatch step and never skips", () => {
    for (const dispatches of [0, 1]) {
      const r = score({ dispatches, writes: [pushed] });
      expect(r["5b"]).toBe("unmeasured");
      expect(r["6c"]).toBe("unmeasured");
      expect(r.run.missingSteps).toEqual([]);
    }
  });

  it("reads 4c.5 ran from a patch event in the window, else unmeasured", () => {
    expect(score({ writes: [patch()] })["4c.5"]).toBe("ran");
    expect(score({ writes: [patch({}, 11)] })["4c.5"]).toBe("unmeasured");
    expect(score({ writes: [patch({}, -1)] })["4c.5"]).toBe("unmeasured");
    expect(score({ writes: [] })["4c.5"]).toBe("unmeasured");
    expect(score({})["4c.5"]).toBe("unmeasured");
  });

  it("does not read 4c.5 ran from claim and release writes alone", () => {
    const writes = [
      patch({ method: "claim", claimPhase: "patch" }, 1),
      patch({ method: "release" }, 9),
    ];
    expect(score({ writes })["4c.5"]).toBe("unmeasured");
  });
});

describe("patch path: review", () => {
  const evidence: [string, Scenario][] = [
    ["a stated 5a.6b line", { stated: ["5a.6b"] }],
    ["a stated 5a.7 line", { stated: ["5a.7"] }],
    ["a patch-source resolved finding", { resolved: [4] }],
  ];

  it.each(evidence)("%s: a dispatch reads 5b ran", (_n, e) => {
    const r = score({ ...e, dispatches: 1, writes: [pushed] });
    expect(r["5b"]).toBe("ran");
    expect(r["6c"]).toBe("unmeasured");
    expect(r["4c.5"]).toBe("unmeasured");
  });

  it.each(evidence)("%s: a push with no dispatch reads 5b skipped", (_n, e) => {
    const r = score({ ...e, writes: [pushed] });
    expect(r["5b"]).toBe("skipped");
    expect(r["6c"]).toBe("unmeasured");
    expect(r.run.missingSteps).toEqual(["5b"]);
  });

  it("is unmeasured with no dispatch and no push", () => {
    expect(score({ stated: ["5a.7"], writes: [patch()] })["5b"]).toBe(
      "unmeasured",
    );
    // A task store without the events never proves a push.
    expect(score({ stated: ["5a.7"] })["5b"]).toBe("unmeasured");
  });

  it("ignores a resolved finding or push outside the window", () => {
    expect(score({ resolved: [20], writes: [pushed] })["5b"]).toBe(
      "unmeasured",
    );
    expect(
      score({
        stated: ["5a.7"],
        writes: [patch({ commitChanged: true }, 20)],
      })["5b"],
    ).toBe("unmeasured");
  });
});

describe("patch path: CI", () => {
  const evidence: [string, Scenario][] = [
    ["a stated 6b.6 line", { stated: ["6b.6"], writes: [pushed] }],
    ["a patch that changed the CI failure", { writes: [ciPush] }],
  ];

  it.each(evidence)("%s: a dispatch reads 6c ran", (_n, e) => {
    const r = score({ ...e, dispatches: 1 });
    expect(r["6c"]).toBe("ran");
    expect(r["5b"]).toBe("unmeasured");
    expect(r["4c.5"]).toBe("unmeasured");
  });

  it.each(evidence)("%s: a push with no dispatch reads 6c skipped", (_n, e) => {
    const r = score({ ...e });
    expect(r["6c"]).toBe("skipped");
    expect(r["5b"]).toBe("unmeasured");
    expect(r.run.missingSteps).toEqual(["6c"]);
  });

  it("has no skipped step when it pushed nothing", () => {
    const r = score({ stated: ["6b.6"], writes: [ciPatch] });
    expect(r["5b"]).toBe("unmeasured");
    expect(r["6c"]).toBe("unmeasured");
    expect(r["4c.5"]).toBe("unmeasured");
    expect(r.run.missingSteps).toEqual([]);
    expect(r.run.adherent).toBe(true);
  });
});

describe("patch path: both", () => {
  const both = { stated: ["5a.7", "6b.6"], writes: [ciPush] };

  it("reads both ran with a dispatch per path, and 4c.5 ran", () => {
    const r = score({ ...both, dispatches: 2 });
    expect(r["5b"]).toBe("ran");
    expect(r["6c"]).toBe("ran");
    expect(r["4c.5"]).toBe("ran");
  });

  it.each([0, 1])("is unmeasured with %d dispatches", (dispatches) => {
    const r = score({ ...both, dispatches });
    expect(r["5b"]).toBe("unmeasured");
    expect(r["6c"]).toBe("unmeasured");
    expect(r.run.missingSteps).toEqual([]);
  });
});

describe("patch path: unfinished runs", () => {
  it.each([
    ["5b", "5a.7"],
    ["6c", "6b.6"],
  ] as const)("holds a would-be %s skip of a cut-off run", (step, stated) => {
    const r = score({ stated: [stated], writes: [pushed], cutOff: true });
    expect(r[step]).toBe("unmeasured");
    expect(r.run.missingSteps).toEqual([]);
    expect(r.run.notJudged).toBe(true);
  });

  it("judges a cut-off run that recorded a dispatch", () => {
    const r = score({ dispatches: 1, stated: ["5a.7"], cutOff: true });
    expect(r["5b"]).toBe("ran");
    expect(r.run.notJudged).toBeUndefined();
    expect(r.run.adherent).toBe(true);
  });
});
