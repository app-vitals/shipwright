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
import type { PatchStepStatus } from "./adherence-patch-path.ts";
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
    "5a.6": status("5a.6"),
    "6b.5": status("6b.5"),
    "5c.5": status("5c.5"),
    "6d.5": status("6d.5"),
    status,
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

describe("patch proofs: claim (5a.6, 6b.5)", () => {
  const claim = (min: number, o: Partial<Write> = {}) =>
    patch({ method: "claim", claimPhase: "patch", ...o }, min);

  const lanes = [
    ["5a.6", "5a.7", "6b.5"],
    ["6b.5", "6b.6", "5a.6"],
  ] as const;

  describe.each(lanes)("%s", (step, stated, other) => {
    const read = (writes: Write[]) => score({ stated: [stated], writes })[step];

    it.each([
      ["the loop's claim just before the run", [claim(-1)]],
      ["a claimNext just before the run", [claim(-1, { method: "claimNext" })]],
      ["a claim at the start of the run", [claim(0)]],
      ["a claim inside the run window", [claim(3)]],
      ["a claim released inside the run", [claim(-1), patch({}, 5)]],
      [
        "a claim after an earlier release",
        [patch({ method: "release" }, -3), claim(-2)],
      ],
      ["a claim as old as the claim TTL", [claim(-65)]],
    ])("reads ran from %s", (_n, writes) => {
      expect(read(writes)).toBe("ran");
    });

    it.each([
      ["no events", []],
      ["a claim after the run", [claim(11)]],
      ["a claim older than the claim TTL", [claim(-66)]],
      [
        "a claim released before the run",
        [claim(-3), patch({ method: "release" }, -2)],
      ],
      ["a claim ended by a patch before the run", [claim(-3), patch({}, -2)]],
      [
        "a claim ended by a complete before the run",
        [claim(-3), patch({ method: "complete" }, -2)],
      ],
      ["a review claim", [claim(-1, { claimPhase: "review" })]],
      ["a merge claim in the window", [claim(3, { claimPhase: "merge" })]],
      ["a claim of unknown phase", [claim(-1, { claimPhase: null })]],
      [
        "a patch claim superseded by a review claim",
        [claim(-3), claim(-2, { claimPhase: "review" })],
      ],
    ])("is unmeasured from %s", (_n, writes) => {
      expect(read(writes)).toBe("unmeasured");
    });

    it("is unmeasured off its path, never skipped", () => {
      const r = score({ stated: [stated], writes: [claim(-1), pushed] });
      expect(r[step]).toBe("ran");
      expect(r[other]).toBe("unmeasured");
      expect(score({ writes: [claim(-1)] })[step]).toBe("unmeasured");
      expect(r.run.missingSteps).not.toContain(step);
    });
  });
});

describe("patch proofs: upsert (5c.5, 6d.5)", () => {
  it("reads 5c.5 ran from a patch event on the review path", () => {
    const r = score({ stated: ["5a.7"], writes: [patch()] });
    expect(r["5c.5"]).toBe("ran");
    expect(r["6d.5"]).toBe("unmeasured");
  });

  it("reads 5c.5 ran from a patch-source resolved finding", () => {
    expect(score({ resolved: [4] })["5c.5"]).toBe("ran");
  });

  it("reads 6d.5 ran from a patch event on the CI path", () => {
    for (const o of [
      { stated: ["6b.6"], writes: [patch()] },
      { writes: [ciPatch] },
    ]) {
      const r = score(o);
      expect(r["6d.5"]).toBe("ran");
      expect(r["5c.5"]).toBe("unmeasured");
    }
  });

  describe("on a run that took both paths", () => {
    const stated = ["5a.7", "6b.6"];

    it.each([
      [
        "a review write only",
        { stated, writes: [pushed] },
        "ran",
        "unmeasured",
      ],
      ["a CI write only", { stated, writes: [ciPush] }, "unmeasured", "ran"],
      ["a write per path", { stated, writes: [pushed, ciPatch] }, "ran", "ran"],
      ["no write", { stated }, "unmeasured", "unmeasured"],
      [
        "a resolved finding and a CI write",
        { resolved: [4], writes: [ciPatch] },
        "ran",
        "ran",
      ],
      [
        "a resolved finding and a review write",
        { stated: ["6b.6"], resolved: [4], writes: [pushed] },
        "ran",
        "unmeasured",
      ],
      [
        "a CI write outside the window",
        {
          stated,
          writes: [pushed, patch({ ciFailureChanged: true }, 11)],
        },
        "ran",
        "unmeasured",
      ],
    ] as [string, Scenario, PatchStepStatus, PatchStepStatus][])(
      "%s proves only its own path",
      (_n, scenario, review, ci) => {
        const r = score(scenario);
        expect(r["5c.5"]).toBe(review);
        expect(r["6d.5"]).toBe(ci);
        expect(r.run.missingSteps).not.toContain("5c.5");
        expect(r.run.missingSteps).not.toContain("6d.5");
      },
    );
  });

  it.each(["5c.5", "6d.5"] as const)("%s is otherwise unmeasured", (step) => {
    const stated = [step === "5c.5" ? "5a.7" : "6b.6"];
    for (const o of [
      { writes: [patch()] },
      { stated },
      { stated, writes: [patch({}, 11)] },
      { stated, writes: [patch({ method: "release" })] },
    ]) {
      const r = score(o);
      expect(r[step]).toBe("unmeasured");
      expect(r.run.missingSteps).not.toContain(step);
    }
  });
});

describe("patch proofs: CI dispatch (6c)", () => {
  it("reads ran when a CI-path run dispatched, even with no push", () => {
    expect(score({ stated: ["6b.6"], dispatches: 1 })["6c"]).toBe("ran");
  });
});

describe("patch proofs: unprovable steps", () => {
  it("never reads 3d, 4a.6, 4b or 6.5 as anything but unmeasured", () => {
    const r = score({
      stated: ["5a.7", "6b.6"],
      dispatches: 2,
      writes: [patch({ method: "claim", claimPhase: "patch" }, -1), ciPush],
    });
    for (const n of ["3d", "4a.6", "4b", "6.5"]) {
      expect(r.status(n)).toBe("unmeasured");
    }
  });
});
