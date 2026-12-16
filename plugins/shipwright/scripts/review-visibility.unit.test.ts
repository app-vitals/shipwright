import { describe, expect, test } from "bun:test";
import {
  classifyPrRepo,
  classifySibling,
  decideSiblingAccess,
  parseCrossRepository,
  type RepoLookup,
  type SiblingAccess,
} from "./review-visibility.ts";

type Raw = string | undefined | null;

const REPO_VIS: Array<[string, Raw, "public" | "private"]> = [
  ["PRIVATE", "PRIVATE", "private"],
  ["INTERNAL", "INTERNAL", "private"],
  ["PUBLIC", "PUBLIC", "public"],
  ["lookup failure", undefined, "public"],
  ["unknown value", "WEIRD", "public"],
];

const SIBLING_VIS: Array<[string, Raw, "public" | "private"]> = [
  ["PUBLIC", "PUBLIC", "public"],
  ["PRIVATE", "PRIVATE", "private"],
  ["INTERNAL", "INTERNAL", "private"],
  ["lookup failure", undefined, "private"],
  ["unknown value", "WEIRD", "private"],
];

const CROSS: Array<[string, boolean | undefined, boolean]> = [
  ["same-repo", false, false],
  ["fork", true, true],
  ["failed lookup", undefined, true],
];

describe("parseCrossRepository", () => {
  const CASES: Array<[string, string, boolean | undefined]> = [
    ["true", "true", true],
    ["false", "false", false],
    ["empty", "", undefined],
    ["null", "null", undefined],
    ["uppercase TRUE", "TRUE", undefined],
    ["garbage", "garbage", undefined],
  ];
  test.each(CASES)("%s", (_n, out, want) => {
    expect(parseCrossRepository(out)).toBe(want);
  });
});

describe("classifiers", () => {
  test.each(REPO_VIS)("PR repo %s", (_n, raw, want) => {
    expect(classifyPrRepo(raw)).toBe(want);
  });
  test.each(SIBLING_VIS)("sibling %s", (_n, raw, want) => {
    expect(classifySibling(raw)).toBe(want);
  });
});

function expected(
  repo: "public" | "private",
  sib: "public" | "private",
  fork: boolean,
): Omit<SiblingAccess, "repo"> {
  if (repo === "private")
    return {
      visibility: sib,
      allowed: true,
      mayCite: true,
      generalTermsOnly: false,
    };
  if (sib === "public")
    return {
      visibility: sib,
      allowed: true,
      mayCite: true,
      generalTermsOnly: false,
    };
  if (fork)
    return {
      visibility: sib,
      allowed: false,
      mayCite: false,
      generalTermsOnly: false,
    };
  return {
    visibility: sib,
    allowed: true,
    mayCite: false,
    generalTermsOnly: true,
  };
}

describe("decideSiblingAccess matrix", () => {
  for (const [rn, rRaw, rWant] of REPO_VIS) {
    for (const [sn, sRaw, sWant] of SIBLING_VIS) {
      for (const [cn, cRaw, cFork] of CROSS) {
        test(`repo ${rn} / sibling ${sn} / ${cn}`, async () => {
          const lookup: RepoLookup = {
            repoVisibility: async (r) => (r === "o/pr" ? rRaw : sRaw),
            isCrossRepository: async () => cRaw,
          };
          const out = await decideSiblingAccess(
            { prRepo: "o/pr", prNumber: 1, siblings: ["o/sib"] },
            lookup,
          );
          expect(out).toEqual([
            { repo: "o/sib", ...expected(rWant, sWant, cFork) },
          ]);
          // A non-public sibling is never marked public.
          if (sWant === "private") expect(out[0]?.visibility).toBe("private");
        });
      }
    }
  }
});

describe("failure handling", () => {
  test("throwing lookups degrade to the safe defaults", async () => {
    const lookup: RepoLookup = {
      repoVisibility: async () => {
        throw new Error("boom");
      },
      isCrossRepository: async () => {
        throw new Error("boom");
      },
    };
    const out = await decideSiblingAccess(
      { prRepo: "o/pr", prNumber: 1, siblings: ["o/a"] },
      lookup,
    );
    // repo => public, fork => true, sibling => private: dropped.
    expect(out).toEqual([
      {
        repo: "o/a",
        visibility: "private",
        allowed: false,
        mayCite: false,
        generalTermsOnly: false,
      },
    ]);
  });

  test("handles several siblings independently", async () => {
    const vis: Record<string, Raw> = {
      "o/pr": "PUBLIC",
      "o/pub": "PUBLIC",
      "o/priv": "PRIVATE",
    };
    const out = await decideSiblingAccess(
      { prRepo: "o/pr", prNumber: 2, siblings: ["o/pub", "o/priv"] },
      {
        repoVisibility: async (r) => vis[r],
        isCrossRepository: async () => true,
      },
    );
    expect(out.map((s) => [s.repo, s.allowed])).toEqual([
      ["o/pub", true],
      ["o/priv", false],
    ]);
  });
});
