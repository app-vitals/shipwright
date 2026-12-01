import { describe, expect, it } from "bun:test";
import { validatePatrolDoc } from "./check-patrol-docs.ts";
import {
  type EnvFinding,
  isoWeekSuffix,
  planTasks,
  renderEnvironmentsDoc,
} from "./environments-scan.ts";

function finding(i: number): EnvFinding {
  return {
    id: "lockfile",
    title: `Item ${i}`,
    why: "reason",
    route: "auto",
    priority: i,
    paths: [`p${i}.json`],
  };
}

describe("renderEnvironmentsDoc", () => {
  it("renders under 150 lines with no count tables, even with many items", () => {
    const many = Array.from({ length: 400 }, (_, i) => finding(i));
    const doc = renderEnvironmentsDoc(many);
    expect(doc.trimEnd().split("\n").length).toBeLessThanOrEqual(150);
    expect(validatePatrolDoc(doc)).toEqual([]);
    expect(doc).not.toMatch(/^\s*\|/m);
  });

  it("states there are no open items when empty", () => {
    const doc = renderEnvironmentsDoc([]);
    expect(doc).toContain("No open items.");
    expect(validatePatrolDoc(doc)).toEqual([]);
  });

  it("lists highest priority first and is timestamp free", () => {
    const doc = renderEnvironmentsDoc([finding(5), finding(1)]);
    expect(doc.indexOf("Item 1")).toBeLessThan(doc.indexOf("Item 5"));
    expect(doc).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

describe("isoWeekSuffix", () => {
  it("formats ISO weeks across a year boundary", () => {
    expect(isoWeekSuffix(new Date("2026-11-28T00:00:00Z"))).toBe("2026-W48");
    expect(isoWeekSuffix(new Date("2027-01-01T00:00:00Z"))).toBe("2026-W53");
  });
});

describe("planTasks branches", () => {
  const now = () => new Date("2026-11-28T00:00:00Z");
  const f = finding(1);

  it("derives the branch from the lowercased task id", () => {
    const [t] = planTasks([f], "acme/Widgets", [], { now });
    expect(t.branch).toBe(`fix/${t.id.toLowerCase()}`);
    expect(t.branch).toBe("fix/environments-lockfile-widgets-2026-w48");
  });

  it("gives two repos different branches for the same finding", () => {
    const [a] = planTasks([f], "acme/widgets", [], { now });
    const [b] = planTasks([f], "acme/gadgets", [], { now });
    expect(a.branch).not.toBe(b.branch);
  });

  it("gives different weeks different branches", () => {
    const [a] = planTasks([f], "acme/widgets", [], { now });
    const [b] = planTasks([f], "acme/widgets", [], {
      now: () => new Date("2026-12-07T00:00:00Z"),
    });
    expect(a.branch).not.toBe(b.branch);
  });
});
