/**
 * Which commits a set's mirrors hold, and what each mirror is called.
 */
import { describe, expect, test } from "bun:test";
import type { Case } from "./format.ts";
import { mirrorName, mirrorPlan } from "./mirror.ts";

const id = (char: string) => char.repeat(40);
const SOURCE = "https://example.com/org/source.git";
const OTHER = "https://example.com/org/other.git";
const PATCHES = "https://example.com/org/patches";

const testCase = (
  repo: string,
  head: Case["head"],
  base: Case["base"],
): Case => ({
  id: "case-1",
  repo,
  head,
  base,
  kind: "clean",
  headDate: "2026-01-01T12:00:00Z",
  title: "Change a file",
  description: "",
  origin: { set: "made-up", bugId: "1" },
  provenance: { derivation: "written by hand", toolVersion: "1" },
  cleanReason: "made up",
});

describe("mirrorPlan", () => {
  test("lists each repository once with every commit read from it", () => {
    const plan = mirrorPlan([
      testCase(SOURCE, { commit: id("b") }, { commit: id("a") }),
      testCase(SOURCE, { commit: id("b") }, { commit: id("c") }),
      testCase(OTHER, { commit: id("d") }, { commit: id("e") }),
    ]);
    expect([...plan]).toEqual([
      [OTHER, [id("d"), id("e")]],
      [SOURCE, [id("a"), id("b"), id("c")]],
    ]);
  });

  test("takes a paths commit from the case's repository", () => {
    const plan = mirrorPlan([
      testCase(
        SOURCE,
        {
          commit: id("a"),
          pathsFrom: { commit: id("f"), paths: ["src/a.ts"] },
        },
        { commit: id("a") },
      ),
    ]);
    expect([...plan]).toEqual([[SOURCE, [id("a"), id("f")]]]);
  });

  test("takes a patch commit from the patch's repository", () => {
    const patch = {
      repo: PATCHES,
      commit: id("9"),
      path: "bugs/1.patch",
      direction: "forward" as const,
    };
    const plan = mirrorPlan([
      testCase(SOURCE, { commit: id("a") }, { commit: id("a"), patch }),
    ]);
    expect([...plan]).toEqual([
      [PATCHES, [id("9")]],
      [SOURCE, [id("a")]],
    ]);
  });

  test("refuses a commit that is not an object id", () => {
    expect(() =>
      mirrorPlan([
        testCase(SOURCE, { commit: "--upload-pack=x" }, { commit: id("a") }),
      ]),
    ).toThrow("not an object id");
  });
});

describe("mirrorName", () => {
  test("is readable and safe as a folder name", () => {
    expect(mirrorName(SOURCE)).toMatch(
      /^example-com-org-source-[0-9a-f]{8}\.git$/,
    );
    expect(mirrorName("https://example.com/../../x y.git")).toMatch(
      /^[A-Za-z0-9-]+\.git$/,
    );
  });

  test("differs for URLs that read alike", () => {
    expect(mirrorName("https://example.com/org/a-b.git")).not.toBe(
      mirrorName("https://example.com/org/a/b.git"),
    );
  });

  test("keeps a long URL short", () => {
    const name = mirrorName(`https://example.com/${"long/".repeat(80)}x.git`);
    expect(name.length).toBeLessThanOrEqual(73);
  });
});
