import { describe, expect, test } from "bun:test";
import { pickKind, selectionOrder } from "./import-selection.ts";

const projects = [
  { name: "Alpha", bugIds: ["1", "2", "3", "4"] },
  { name: "Beta", bugIds: ["1", "2"] },
  { name: "Gamma", bugIds: ["1", "2", "3"] },
];
const names = (seed: string) =>
  selectionOrder(seed, projects).map((b) => `${b.project}-${b.bugId}`);

describe("selectionOrder", () => {
  test("holds every bug once and repeats for a seed", () => {
    expect(new Set(names("1")).size).toBe(9);
    expect(names("1")).toEqual(names("1"));
  });

  test("does not depend on the order the source lists things in", () => {
    const shuffled = [...projects]
      .reverse()
      .map((p) => ({ ...p, bugIds: [...p.bugIds].reverse() }));
    expect(selectionOrder("1", shuffled)).toEqual(
      selectionOrder("1", projects),
    );
  });

  test("another seed gives another order", () => {
    const orders = new Set(["1", "2", "3", "4"].map((s) => names(s).join()));
    expect(orders.size).toBeGreaterThan(1);
  });

  test("takes one bug from each project in turn", () => {
    const order = selectionOrder("1", projects).map((b) => b.project);
    for (const round of [order.slice(0, 3), order.slice(3, 6)])
      expect(new Set(round).size).toBe(3);
    // Beta runs out; the others carry on.
    expect(order.slice(6).sort()).toEqual(["Alpha", "Alpha", "Gamma"].sort());
  });
});

describe("pickKind", () => {
  const want = { defect: 2, clean: 2 };
  const none = { defect: 0, clean: 0 };

  test("gives the kind the project has fewer of", () => {
    expect(pickKind({ defect: 1, clean: 0 }, none, want)).toBe("clean");
    expect(pickKind({ defect: 0, clean: 1 }, none, want)).toBe("defect");
  });

  test("breaks a tie by the kind with fewer overall, then defect", () => {
    expect(pickKind(none, { defect: 1, clean: 0 }, want)).toBe("clean");
    expect(pickKind(none, none, want)).toBe("defect");
  });

  test("never goes past a wanted count", () => {
    expect(pickKind(none, { defect: 2, clean: 0 }, want)).toBe("clean");
    expect(
      pickKind({ defect: 0, clean: 1 }, { defect: 2, clean: 1 }, want),
    ).toBe("clean");
    expect(pickKind(none, want, want)).toBeUndefined();
  });
});
