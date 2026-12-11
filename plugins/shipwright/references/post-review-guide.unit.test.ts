import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const POST_REVIEW_GUIDE_PATH = join(import.meta.dir, "post-review-guide.md");

let content: string;
let bodyGuidelinesSection: string;

beforeAll(() => {
  content = readFileSync(POST_REVIEW_GUIDE_PATH, "utf-8");

  const startIdx = content.indexOf("### Body Guidelines");
  const endIdx = content.indexOf("### Tone");
  expect(startIdx).toBeGreaterThan(-1);
  expect(endIdx).toBeGreaterThan(startIdx);
  bodyGuidelinesSection = content.slice(startIdx, endIdx);
});

describe("post-review-guide.md — CPF-2.2 verdict phrase requirement", () => {
  it("APPROVE example body includes the literal phrase 'Verdict: APPROVE'", () => {
    expect(bodyGuidelinesSection.includes("Verdict: APPROVE")).toBe(true);
  });

  it("COMMENT example body includes the literal phrase 'Verdict: COMMENT'", () => {
    expect(bodyGuidelinesSection.includes("Verdict: COMMENT")).toBe(true);
  });

  it("notes that the phrase is load-bearing for check-patch.ts's self-review dedup, not just stylistic", () => {
    expect(bodyGuidelinesSection.includes("check-patch.ts")).toBe(true);
    const mentionsLoadBearing =
      bodyGuidelinesSection.includes("load-bearing") ||
      bodyGuidelinesSection.includes("load bearing");
    expect(mentionsLoadBearing).toBe(true);
  });
});

describe("post-review-guide.md — withheld-findings sentence", () => {
  it("appends a withheld-count sentence only when counts are above zero, without enumerating findings", () => {
    const flat = content.replace(/\s+/g, " ");
    expect(flat).toContain("were not posted.");
    expect(flat).toContain("Add nothing when both counts are zero");
    expect(flat).toContain("Don't enumerate findings in the body");
  });
});

describe("post-review-guide.md — reviewer attribution", () => {
  const flat = () => content.replace(/\s+/g, " ");

  it("describes the source line and the roster block", () => {
    expect(flat()).toContain("`Reported by: {types}`");
    expect(flat()).toContain("a `Reviewers:` line followed by one line per reviewer");
    expect(flat()).toContain("`- type (model, N findings|no findings)`");
    expect(flat()).toContain("configured order");
    expect(flat()).toContain("before any risk details block");
  });

  it("states it applies only to multi-reviewer reviews", () => {
    const start = content.indexOf("### Reviewer Attribution");
    expect(start).toBeGreaterThan(-1);
    const section = content.slice(start, content.indexOf("### Tone")).replace(/\s+/g, " ");
    expect(section).toContain("multi-reviewer reviews only");
    expect(section).toContain("single-reviewer review is written exactly as above");
    expect(section).toContain("never contains the word `verdict`");
  });
});
