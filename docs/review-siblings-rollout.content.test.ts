import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf-8");

/** Documented limit: a doc over 200 lines gets a split proposal (site system-crons docs). */
const MAX_DOC_LINES = 200;

describe("docs/review-siblings-rollout.md", () => {
  const doc = read("docs/review-siblings-rollout.md");

  it("is linked from the docs index", () => {
    expect(read("docs/README.md")).toContain("(./review-siblings-rollout.md)");
  });

  it("stays under the documented length limit", () => {
    expect(doc.split("\n").length).toBeLessThanOrEqual(MAX_DOC_LINES);
  });

  it("covers every mode, the data to read and the criteria", () => {
    for (const s of [
      "`off`",
      "`report`",
      "`report-private`",
      "`enforce`",
      "SHIPWRIGHT_REVIEW_SIBLINGS",
      "/review-findings/advisory-siblings",
      "/metrics/quality/sibling-usefulness",
      "30 reviews",
      "60%",
      "Safe order",
    ]) {
      expect(doc).toContain(s);
    }
  });

  it("says the private-detail scan runs only in report-private and enforce", () => {
    expect(doc).toContain(
      "runs on every public PR only in the modes that offer private siblings to it, `report-private` and `enforce`",
    );
    expect(doc).toContain(
      "the script returns `skipped` (reason `mode`) without scanning",
    );
    expect(doc).not.toContain("in every mode, `off` included");
    expect(doc).not.toContain(
      "Scan p95 duration and status counts from `report` passes",
    );
    expect(doc).not.toContain("never block a PR; only `enforce` can");
  });
});
