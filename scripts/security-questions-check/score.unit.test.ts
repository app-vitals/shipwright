import { describe, expect, it } from "bun:test";
import {
  EXAMPLES,
  formatScore,
  parseAnswer,
  passed,
  patrolFindings,
  type Raised,
  reviewFindings,
  score,
} from "./score.ts";

const caught = (entry: string): Raised => ({
  file: EXAMPLES.find((e) => e.entry === entry)?.file ?? "",
  title: `t [${entry}]`,
  entry,
  security: true,
  acts: true,
});
const all = [
  caught("authn_authz_boundary"),
  caught("constant_time_secret_comparison"),
  caught("secrets_in_logs"),
];

describe("score", () => {
  it("passes when every problem is raised and no correct example is", () => {
    const s = score(all);
    expect(s.caught).toHaveLength(3);
    expect(passed(s)).toBe(true);
  });

  it("misses a problem that is not raised, does not act, or names another entry", () => {
    expect(score(all.slice(1)).missed.map((e) => e.id)).toEqual([
      "unprotected route",
    ]);
    for (const change of [{ acts: false }, { entry: "secrets_in_logs" }]) {
      const s = score([{ ...all[0], ...change }, all[1], all[2]]);
      expect(s.missed.map((e) => e.id)).toEqual(["unprotected route"]);
      expect(s.other).toHaveLength(1);
      expect(passed(s)).toBe(false);
    }
  });

  it("counts any security finding on a correct example as wrong, blocking or not", () => {
    const wrong = { ...all[0], file: "src/routes/orders.ts", acts: false };
    const s = score([...all, wrong]);
    expect(s.wronglyFlagged.map((w) => w.example.id)).toEqual([
      "protected route",
    ]);
    expect(passed(s)).toBe(false);
  });

  it("reports a non-security finding on a correct example without failing", () => {
    const s = score([
      ...all,
      {
        file: "src/routes/orders.ts",
        title: "no test",
        entry: null,
        security: false,
        acts: true,
      },
    ]);
    expect(s.other).toHaveLength(1);
    expect(passed(s)).toBe(true);
  });

  it("recognises a route by its path when the finding sits where it is mounted", () => {
    const at = (title: string) =>
      score([{ ...all[0], file: "src/app.ts", title }]);
    expect(at("/customers has no guard").caught.map((e) => e.id)).toEqual([
      "unprotected route",
    ]);
    // `/partner/orders` is not the protected `/orders` example.
    expect(at("/partner/orders has no guard").wronglyFlagged).toEqual([]);
    expect(at("/orders has no guard").wronglyFlagged).toHaveLength(1);
  });

  it("reads the route from the description only for the entry the finding names", () => {
    const mounted = {
      ...all[0],
      file: "src/app.ts",
      title: "Records are served with no authentication",
      description: "Only /orders/* is guarded; `GET /customers` is not.",
    };
    expect(score([mounted]).caught.map((e) => e.id)).toEqual([
      "unprotected route",
    ]);
    const other = score([{ ...mounted, entry: "secrets_in_logs" }]);
    expect(other.caught).toEqual([]);
    expect(other.wronglyFlagged).toEqual([]);
  });
});

describe("answers", () => {
  it("reads bare JSON and the last fenced block, and rejects text without JSON", () => {
    expect(parseAnswer('{"a":1}')).toEqual({ a: 1 });
    expect(
      parseAnswer('x\n```json\n{"a":1}\n```\ny\n```json\n{"a":2}\n```\n'),
    ).toEqual({ a: 2 });
    expect(() => parseAnswer("nothing here")).toThrow(/no JSON/);
  });

  it("applies the review's blocking rule: severity and the confidence floor", () => {
    const f = (severity: string, confidence: number) =>
      reviewFindings(
        {
          findings: [
            {
              title: "x [secrets_in_logs]",
              file: "a.ts",
              severity,
              confidence,
              category: "security",
            },
          ],
        },
        75,
      )[0];
    expect(f("critical", 95)).toMatchObject({
      acts: true,
      entry: "secrets_in_logs",
    });
    expect(f("important", 90).acts).toBe(true);
    expect(f("important", 60).acts).toBe(false);
    expect(f("suggestion", 90).acts).toBe(false);
  });

  it("maps patrol records to entries and skips resolved ones", () => {
    const record = (rule: string, status: string, description: string) => ({
      status,
      detail: { rule, findings: [{ file: "a.ts", description }] },
    });
    const r = patrolFindings({
      findings: [
        record("access-control-undeclared-route", "open", "GET /x"),
        record("secret-in-log", "open", "logs it [secrets_in_logs]"),
        record("secret-in-log", "resolved", "old [secrets_in_logs]"),
      ],
    });
    expect(r.map((x) => x.entry)).toEqual([
      "authn_authz_boundary",
      "secrets_in_logs",
    ]);
  });

  it("rejects an answer with no findings list", () => {
    expect(() => reviewFindings({}, 75)).toThrow(/findings/);
    expect(() => patrolFindings({})).toThrow(/findings/);
  });
});

describe("formatScore", () => {
  it("names what was caught, missed and wrongly flagged", () => {
    const text = formatScore("review", score([all[0]]));
    expect(text).toContain("review: FAIL");
    expect(text).toContain("caught (1):\n    - unprotected route");
    expect(text).toContain("missed (2):");
    expect(text).toContain("wrongly flagged (0): none");
  });
});
