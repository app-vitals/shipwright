import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkReviewDisclosure,
  DeadlineError,
  FIXED_TEXT,
  fallbackReview,
  holdReview,
  proofLine,
  protectedLines,
  type ReviewJson,
  reasonOf,
  verdictPrefix,
} from "./check-review-disclosure.ts";
import { validateReviewVerdict } from "./compute-review-verdict.ts";
import type { RepoLookup } from "./review-visibility.ts";

const PR = "acme/widgets";
const SECRET_LINE =
  "const apiSecretToken = deriveHiddenValue(seed, 42, 'zeta');";
const ROSTER = [
  "Reviewers:",
  "- shipwright:code-reviewer (sonnet, 1 finding)",
  "- acme-secretrepo-reviewer (sonnet, no findings)",
].join("\n");

let root: string;
let prDir: string;
let privDir: string;

function put(dir: string, rel: string, content: string) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/** Commit every file under `dir` in a real git repo: the check searches tracked files only. */
function track(dir: string) {
  const g = (...a: string[]) =>
    spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  g("init", "-q");
  g("add", "-A");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "disclosure-unit-"));
  prDir = join(root, "repos", "widgets");
  privDir = join(root, "repos", "secretrepo");
  put(prDir, "src/shared.ts", "export const shared = 1;\n");
  put(prDir, "src/own.ts", "export const own = 2;\n");
  put(privDir, "src/shared.ts", "export const shared = 1;\n");
  put(privDir, "lib/hidden/engine.ts", `${SECRET_LINE}\n`);
  track(prDir);
  track(privDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const lookup = (vis: Record<string, string | undefined>): RepoLookup => ({
  repoVisibility: async (r) => {
    if (!(r in vis)) throw new Error("lookup failed");
    return vis[r];
  },
  isCrossRepository: async () => false,
});

const deps = (vis: Record<string, string | undefined> = {}) => ({
  lookup: lookup(vis),
  findDirs: () => [
    { repo: PR, dir: prDir },
    { repo: "acme/secretrepo", dir: privDir },
  ],
});

const review = (body: string, comments: ReviewJson["comments"] = []) =>
  ({ commit_id: "abc", event: "COMMENT", body, comments }) as ReviewJson;
const run = (r: ReviewJson, d = deps(), diff = "") =>
  checkReviewDisclosure(
    { review: r, repo: PR, workspaceRoot: root, diff, mode: "enforce" },
    d,
  );

describe("protectedLines", () => {
  it("protects roster and reported-by lines only", () => {
    const text = `Verdict: COMMENT — x\nprose\n${ROSTER}\nReported by: a`;
    expect(protectedLines(text)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
    ]);
  });
});

describe("verdictPrefix", () => {
  it("covers the label and separator, not the summary", () => {
    expect(verdictPrefix("Verdict: COMMENT — x y")).toBe("Verdict: COMMENT — ");
    expect(verdictPrefix("**Verdict:** **APPROVE** - ok")).toBe(
      "**Verdict:** **APPROVE** - ",
    );
    expect(verdictPrefix("Verdict: COMMENT")).toBe("Verdict: COMMENT");
    expect(verdictPrefix("prose")).toBe("");
  });
});

describe("checkReviewDisclosure", () => {
  it("rewrites a comment naming the private repo, keeping file and line", async () => {
    const r = review("Verdict: COMMENT — see inline", [
      {
        path: "src/own.ts",
        line: 7,
        side: "RIGHT",
        body: "Mismatch with acme/secretrepo here.\nReported by: shipwright:code-reviewer",
      },
    ]);
    const res = await run(r);
    expect(res.status).toBe("rewritten");
    const c = res.review.comments?.[0] as Record<string, unknown>;
    expect(c.path).toBe("src/own.ts");
    expect(c.line).toBe(7);
    expect(c.body).toBe(
      `${FIXED_TEXT}\n\nReported by: shipwright:code-reviewer`,
    );
    expect(res.rewritten).toEqual([
      {
        kind: "comment",
        path: "src/own.ts",
        line: 7,
        original: r.comments?.[0]?.body as string,
      },
    ]);
  });

  it("matches the bare name as a whole word only", async () => {
    const hit = await run(review("Verdict: COMMENT\nCompare with secretrepo."));
    expect(hit.status).toBe("rewritten");
    const miss = await run(
      review("Verdict: COMMENT\nA secretrepository word."),
    );
    expect(miss.status).toBe("unchanged");
  });

  it("rewrites only the affected sentence of the body", async () => {
    const body = `Verdict: COMMENT — ok\nFirst is fine. Uses lib/hidden/engine.ts oddly. Last is fine.\n${ROSTER}`;
    const res = await run(review(body));
    expect(res.review.body).toBe(
      `Verdict: COMMENT — ok\nFirst is fine. ${FIXED_TEXT} Last is fine.\n${ROSTER}`,
    );
    expect(res.rewritten[0].original).toBe("Uses lib/hidden/engine.ts oddly.");
  });

  it("rewrites a copied line of 40+ characters", async () => {
    const res = await run(
      review("Verdict: COMMENT", [
        { path: "a.ts", line: 1, body: `Looks like \`${SECRET_LINE}\`` },
      ]),
    );
    expect(res.status).toBe("rewritten");
  });

  it("does not trigger on names, paths or lines that also exist in the PR repo", async () => {
    put(prDir, "docs/secretrepo-notes.md", `${SECRET_LINE}\nsecretrepo\n`);
    put(privDir, "src/own.ts", "export const own = 2;\n");
    track(prDir);
    track(privDir);
    const r = review(
      `Verdict: COMMENT\nSee secretrepo and src/shared.ts and src/own.ts.\n${SECRET_LINE}`,
      [
        {
          path: "src/own.ts",
          line: 1,
          body: `Use src/shared.ts: ${SECRET_LINE}`,
        },
      ],
    );
    const res = await run(r);
    expect(res.status).toBe("unchanged");
    expect(res.review).toBe(r);
  });

  it("treats text in the diff as not private", async () => {
    const res = await run(
      review(`Verdict: COMMENT\n${SECRET_LINE}`),
      deps(),
      `+${SECRET_LINE}\n`,
    );
    expect(res.status).toBe("unchanged");
  });

  it("treats a path the diff adds as not private", async () => {
    const r = review("Verdict: COMMENT\nUses lib/hidden/engine.ts oddly.");
    const diff = [
      "diff --git a/lib/hidden/engine.ts b/lib/hidden/engine.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/lib/hidden/engine.ts",
      "@@ -0,0 +1 @@",
      "+export const engine = 1;",
      "",
    ].join("\n");
    const res = await run(r, deps(), diff);
    expect(res.status).toBe("unchanged");
    expect(res.review).toBe(r);
  });

  it("returns a review with no private detail unchanged", async () => {
    const r = review("Verdict: APPROVE — fine", [
      { path: "src/own.ts", line: 3, body: "Nit: rename this variable." },
    ]);
    const res = await run(r);
    expect(res.status).toBe("unchanged");
    expect(res.review).toBe(r);
  });

  it("never rewrites a private pull request", async () => {
    const r = review("Verdict: COMMENT\nSee acme/secretrepo.");
    const res = await run(r, deps({ [PR]: "PRIVATE" }));
    expect(res.status).toBe("unchanged");
    expect(res.review).toBe(r);
  });

  it("still checks when every lookup fails (unlisted private clone)", async () => {
    const res = await run(review("Verdict: COMMENT\nSee acme/secretrepo."));
    expect(res.status).toBe("rewritten");
  });

  it("skips a clone confirmed public", async () => {
    const res = await run(
      review("Verdict: COMMENT\nSee acme/secretrepo."),
      deps({ "acme/secretrepo": "PUBLIC" }),
    );
    expect(res.status).toBe("unchanged");
  });

  it("keeps Verdict, roster and Reported by lines and the result passes the verdict check", async () => {
    const body = `Verdict: COMMENT — summary\nProblem in acme/secretrepo.\n${ROSTER}`;
    const res = await run(review(body));
    expect(res.review.body).toContain("Verdict: COMMENT — summary");
    expect(res.review.body).toContain(ROSTER);
    expect(res.review.body).not.toContain("Problem in");
    expect(
      validateReviewVerdict({
        selfReview: false,
        unaddressedFindings: false,
        currentPassHasBlockingFindings: true,
        body: res.review.body,
      }).valid,
    ).toBe(true);
  });

  it("rewrites a private detail in the Verdict line's summary, keeping the label", async () => {
    const body = `Verdict: COMMENT — drifts from acme/secretrepo ledger format\nOther prose.\n${ROSTER}`;
    const res = await run(review(body));
    expect(res.status).toBe("rewritten");
    expect(res.review.body).toBe(
      `Verdict: COMMENT — ${FIXED_TEXT}\nOther prose.\n${ROSTER}`,
    );
    expect(res.rewritten).toEqual([
      { kind: "body", original: "drifts from acme/secretrepo ledger format" },
    ]);
    expect(
      validateReviewVerdict({
        selfReview: false,
        unaddressedFindings: false,
        currentPassHasBlockingFindings: true,
        body: res.review.body,
      }).valid,
    ).toBe(true);
  });

  it("does not count slow visibility lookups against the time limit", async () => {
    const slow: RepoLookup = {
      repoVisibility: async () => {
        await Bun.sleep(150);
        return undefined;
      },
      isCrossRepository: async () => false,
    };
    // Two lookups at 150 ms each would use up a 200 ms limit if counted.
    const res = await checkReviewDisclosure(
      {
        review: review("Verdict: COMMENT\nSee acme/secretrepo."),
        repo: PR,
        workspaceRoot: root,
        mode: "enforce",
      },
      { ...deps(), lookup: slow, timeoutMs: 200 },
    );
    expect(res.status).toBe("rewritten");
  });

  it("does not repeat visibility lookups on the retry", async () => {
    const seen: string[] = [];
    let attempts = 0;
    const counting: RepoLookup = {
      repoVisibility: async (r) => {
        seen.push(r);
        return undefined;
      },
      isCrossRepository: async () => false,
    };
    const res = await checkReviewDisclosure(
      {
        review: review("Verdict: COMMENT\nSee acme/secretrepo."),
        repo: PR,
        workspaceRoot: root,
        mode: "enforce",
      },
      {
        lookup: counting,
        findDirs: () => {
          if (attempts++ === 0) throw new Error("boom");
          return deps().findDirs();
        },
      },
    );
    expect(attempts).toBe(2);
    expect(res.status).toBe("rewritten");
    expect(seen).toEqual([PR, "acme/secretrepo"]);
  });

  it("falls back after a second failure with fixed text for every finding", async () => {
    let calls = 0;
    const bad: RepoLookup = {
      repoVisibility: async () => "PUBLIC",
      isCrossRepository: async () => false,
    };
    const res = await checkReviewDisclosure(
      {
        review: review(`Verdict: COMMENT — s\nsome text\n${ROSTER}`, [
          { path: "a.ts", line: 2, body: "x\nReported by: r" },
          { path: "b.ts", line: 9, body: "y" },
        ]),
        repo: PR,
        workspaceRoot: root,
        mode: "enforce",
      },
      {
        lookup: bad,
        findDirs: () => {
          calls++;
          throw new Error("boom");
        },
      },
    );
    expect(calls).toBe(2);
    expect(res.status).toBe("fallback");
    expect(res.review.body).toBe(
      `Verdict: COMMENT\n2 findings replaced.\n${FIXED_TEXT}\n${ROSTER}`,
    );
    expect(res.review.comments?.map((c) => c.body)).toEqual([
      `${FIXED_TEXT}\n\nReported by: r`,
      FIXED_TEXT,
    ]);
    expect(res.review.comments?.map((c) => c.line)).toEqual([2, 9]);
    expect(res.rewritten).toHaveLength(3);
  });

  it.each(["enforce", undefined] as const)(
    "a scan failure in mode %p keeps only the Verdict label, never the unscanned summary",
    async (mode) => {
      const res = await checkReviewDisclosure(
        {
          review: review(
            `Verdict: COMMENT — touches hiddenvault internals\n${SECRET_LINE}\n${ROSTER}`,
          ),
          repo: PR,
          workspaceRoot: root,
          mode: mode ?? "enforce",
        },
        { ...deps(), timeoutMs: -1 },
      );
      expect(res.status).toBe("fallback");
      expect(res.reason).toBe("timeout");
      expect(res.review.body).toBe(
        `Verdict: COMMENT\n0 findings replaced.\n${FIXED_TEXT}\n${ROSTER}`,
      );
      expect(res.review.body).not.toContain("hiddenvault");
    },
  );

  it("falls back on timeout", async () => {
    const res = await checkReviewDisclosure(
      {
        review: review(`Verdict: COMMENT\n${SECRET_LINE}`),
        repo: PR,
        workspaceRoot: root,
        mode: "enforce",
      },
      { ...deps(), timeoutMs: -1 },
    );
    expect(res.status).toBe("fallback");
  });
});

describe("fallbackReview", () => {
  it("keeps the verdict line, a findings count, the fixed text and the roster", () => {
    const r = fallbackReview(review(`Verdict: APPROVE\nx\n${ROSTER}`));
    expect(r.review.body).toBe(
      `Verdict: APPROVE\n0 findings replaced.\n${FIXED_TEXT}\n${ROSTER}`,
    );
  });

  it("keeps only the Verdict label (drops the unscanned summary) and counts the inline findings", () => {
    const rv = review(`Verdict: COMMENT — two small issues\nx\n${ROSTER}`);
    rv.comments = [
      { path: "a.ts", line: 1, body: "one" },
      { path: "b.ts", line: 2, body: "two" },
    ];
    const r = fallbackReview(rv);
    expect(r.review.body).toBe(
      `Verdict: COMMENT\n2 findings replaced.\n${FIXED_TEXT}\n${ROSTER}`,
    );
    expect(r.review.body).not.toContain("two small issues");
  });
});

describe("holdReview (report-private)", () => {
  const rv = () => {
    const r = review(`Verdict: COMMENT — summary\nx\n${ROSTER}`);
    r.comments = [
      { path: "a.ts", line: 1, body: "one" },
      { path: "b.ts", line: 2, body: "two" },
    ];
    return r;
  };

  it("holds every inline finding and cuts the body, with no placeholder text", () => {
    const r = holdReview(rv());
    expect(r.status).toBe("held");
    expect(r.review.comments).toEqual([]);
    expect(r.held).toEqual([
      { path: "a.ts", line: 1 },
      { path: "b.ts", line: 2 },
      { path: null, line: null },
    ]);
    expect(r.review.body).toBe(
      `Verdict: COMMENT\n3 findings held for review.\n${ROSTER}`,
    );
    expect(r.review.body).not.toContain(FIXED_TEXT);
    expect(r.rewritten.map((x) => x.original)).toEqual([
      "one",
      "two",
      rv().body,
    ]);
  });

  it("holds only the eligible findings and still cuts the body", () => {
    const r = holdReview(rv(), [{ path: "b.ts", line: 2 }]);
    expect(r.review.comments?.map((c) => c.body)).toEqual(["one"]);
    expect(r.held).toEqual([
      { path: "b.ts", line: 2 },
      { path: null, line: null },
    ]);
    expect(r.review.body).toBe(
      `Verdict: COMMENT\n2 findings held for review.\n${ROSTER}`,
    );
  });

  it("adds to Step 8's held sentence on a failure instead of writing a second one", () => {
    const r = holdReview(
      review(
        `Verdict: COMMENT — summary\n1 finding held for review.\nfolded finding\n${ROSTER}`,
        [{ path: "a.ts", line: 1, body: "one" }],
      ),
    );
    expect(r.review.body).toBe(
      `Verdict: COMMENT\n3 findings held for review.\n${ROSTER}`,
    );
    expect(r.review.body.match(/held for review/g)).toHaveLength(1);
  });

  it("does not count a body that only carries the label, held sentence and roster", () => {
    const r = holdReview(
      review(`Verdict: APPROVE\n2 findings held for review.\n${ROSTER}`, [
        { path: "a.ts", line: 1, body: "one" },
      ]),
    );
    expect(r.held).toEqual([{ path: "a.ts", line: 1 }]);
    expect(r.review.body).toBe(
      `Verdict: APPROVE\n3 findings held for review.\n${ROSTER}`,
    );
  });

  it("leaves the body alone when nothing is held", () => {
    const r = holdReview(rv(), []);
    expect(r.review.body).toBe(rv().body);
    expect(r.held).toEqual([]);
  });

  it("a scan failure in report-private never posts the fixed text", async () => {
    const res = await checkReviewDisclosure(
      {
        review: rv(),
        repo: PR,
        workspaceRoot: root,
        mode: "report-private",
      },
      {
        lookup: {
          repoVisibility: async () => "PUBLIC",
          isCrossRepository: async () => false,
        },
        findDirs: () => {
          throw new Error("boom");
        },
      },
    );
    expect(res.status).toBe("held");
    expect(res.reason).toBe("error");
    expect(JSON.stringify(res.review)).not.toContain(FIXED_TEXT);
    expect(res.review.comments).toEqual([]);
  });

  it("a scan hit in report-private holds the flagged finding with no fixed text", async () => {
    const res = await checkReviewDisclosure(
      {
        review: review(`Verdict: COMMENT — summary\n${ROSTER}`, [
          {
            path: "src/own.ts",
            line: 1,
            body: `Looks like \`${SECRET_LINE}\``,
          },
          { path: "src/own.ts", line: 2, body: "Rename this variable." },
        ]),
        repo: PR,
        workspaceRoot: root,
        diff: "",
        mode: "report-private",
      },
      deps(),
    );
    expect(res.status).toBe("held");
    expect(res.reason).toBe("hit");
    expect(res.held).toEqual([{ path: "src/own.ts", line: 1 }]);
    expect(res.review.comments?.map((c) => c.body)).toEqual([
      "Rename this variable.",
    ]);
    expect(JSON.stringify(res.review)).not.toContain(FIXED_TEXT);
    expect(JSON.stringify(res.review)).not.toContain(SECRET_LINE);
    expect(res.review.body).toBe(
      `Verdict: COMMENT — summary\n1 finding held for review.\n${ROSTER}`,
    );
    expect(res.rewritten).toEqual([
      {
        kind: "comment",
        path: "src/own.ts",
        line: 1,
        original: `Looks like \`${SECRET_LINE}\``,
      },
    ]);
  });

  it("a scan hit in report-private drops a flagged body sentence and holds it", async () => {
    const res = await checkReviewDisclosure(
      {
        review: review(
          `Verdict: COMMENT — summary\nFirst is fine. Uses lib/hidden/engine.ts oddly.\n${ROSTER}`,
        ),
        repo: PR,
        workspaceRoot: root,
        diff: "",
        mode: "report-private",
      },
      deps(),
    );
    expect(res.status).toBe("held");
    expect(res.reason).toBe("hit");
    expect(res.review.body).not.toContain("lib/hidden/engine.ts");
    expect(res.review.body).toContain("First is fine.");
    expect(JSON.stringify(res.review)).not.toContain(FIXED_TEXT);
    expect(res.held).toEqual([{ path: null, line: null }]);
    expect(res.rewritten).toEqual([
      { kind: "body", original: "Uses lib/hidden/engine.ts oddly." },
    ]);
  });

  it("a scan hit adds to Step 8's held sentence", async () => {
    const res = await checkReviewDisclosure(
      {
        review: review(
          `Verdict: COMMENT — summary\n2 findings held for review.\n${ROSTER}`,
          [
            {
              path: "src/own.ts",
              line: 1,
              body: `Looks like \`${SECRET_LINE}\``,
            },
          ],
        ),
        repo: PR,
        workspaceRoot: root,
        diff: "",
        mode: "report-private",
      },
      deps(),
    );
    expect(res.status).toBe("held");
    expect(res.review.body).toBe(
      `Verdict: COMMENT — summary\n3 findings held for review.\n${ROSTER}`,
    );
  });
});

describe("reasonOf", () => {
  it("maps outcomes to a reason", () => {
    expect(reasonOf("unchanged")).toBe("none");
    expect(reasonOf("rewritten")).toBe("hit");
    expect(reasonOf("fallback")).toBe("hit");
    expect(reasonOf("held")).toBe("hit");
    expect(reasonOf("error")).toBe("error");
    expect(reasonOf("fallback", new Error("boom"))).toBe("error");
    expect(reasonOf("fallback", new DeadlineError("timeout"))).toBe("timeout");
  });
});

describe("result shape", () => {
  it("reports reason and duration", async () => {
    const clean = await run(review("Verdict: COMMENT\nA minor wording issue."));
    expect(clean.reason).toBe("none");
    expect(clean.durationMs).toBeGreaterThanOrEqual(0);
    const hit = await run(review(`Verdict: COMMENT\n${SECRET_LINE}`));
    expect(hit.reason).toBe("hit");
  });
});

describe("checkReviewDisclosure mode matrix", () => {
  const leaky = () =>
    review("Verdict: COMMENT — see inline", [
      {
        path: "src/own.ts",
        line: 7,
        side: "RIGHT",
        body: "Mismatch with acme/secretrepo here.",
      },
    ]);
  const call = (mode: string | undefined, env: Record<string, string> = {}) =>
    checkReviewDisclosure(
      {
        review: leaky(),
        repo: PR,
        workspaceRoot: root,
        ...(mode === undefined ? {} : { mode }),
      },
      { ...deps(), env },
    );

  it.each([
    ["off", undefined],
    ["report", undefined],
    ["unknown-value", undefined],
    [undefined, undefined],
    [undefined, "off"],
    [undefined, "report"],
    [undefined, "bogus"],
  ] as const)(
    "mode %p env %p skips and never rewrites a hit",
    async (mode, envMode) => {
      const res = await call(
        mode,
        envMode ? { SHIPWRIGHT_REVIEW_SIBLINGS: envMode } : {},
      );
      expect(res.status).toBe("skipped");
      expect(res.reason).toBe("mode");
      expect(res.rewritten).toEqual([]);
      expect(res.review).toEqual(leaky());
      expect(proofLine(res)).toBe("10.4 private-detail check: skipped (mode)");
    },
  );

  it("enforce rewrites a hit", async () => {
    const res = await call("enforce");
    expect(res.status).toBe("rewritten");
    expect(res.review.comments?.[0]?.body).toBe(FIXED_TEXT);
  });

  it("report-private holds a hit", async () => {
    const res = await call("report-private");
    expect(res.status).toBe("held");
  });

  it("an omitted mode uses the environment default", async () => {
    expect(
      (await call(undefined, { SHIPWRIGHT_REVIEW_SIBLINGS: "enforce" })).status,
    ).toBe("rewritten");
    expect(
      (await call(undefined, { SHIPWRIGHT_REVIEW_SIBLINGS: "report-private" }))
        .status,
    ).toBe("held");
  });

  it("formats the proof line for a run", () => {
    expect(
      proofLine({ status: "unchanged", reason: "none", durationMs: 12 }),
    ).toBe("10.4 private-detail check: unchanged (none, 12 ms)");
  });
});
