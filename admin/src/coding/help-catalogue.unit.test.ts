import { describe, expect, test } from "bun:test";
import { HELP_GLOSSARY_URL, renderHelpTip } from "./help-catalogue.ts";

describe("renderHelpTip", () => {
  test("renders the shared tooltip with a glossary link for a known id", () => {
    const html = renderHelpTip("review-cycles", "Review Cycles");
    expect(html).toContain('role="tooltip"');
    expect(html).toContain('id="help-review-cycles"');
    expect(html).toContain('aria-label="About Review Cycles"');
    expect(html).toContain(`href="${HELP_GLOSSARY_URL}#review-cycles"`);
  });

  test("renders nothing for an unknown id", () => {
    expect(renderHelpTip("no-such-id", "Nothing")).toBe("");
    expect(renderHelpTip("constructor", "Nothing")).toBe("");
  });

  test("align end and a summary override are honoured and escaped", () => {
    const html = renderHelpTip("sessions-pager", "pager", {
      align: "end",
      summary: "a <b> note",
    });
    expect(html).toContain("info-tip-end");
    expect(html).toContain("a &lt;b&gt; note");
  });
});

describe("cron settings and agent card entries (admin-ui-tooltips-8.1)", () => {
  test("every new id renders a tooltip", () => {
    for (const id of [
      "cron-built-in",
      "cron-custom",
      "cron-schedule",
      "cron-scope",
      "cron-repositories",
      "cron-max-open-tasks",
      "cron-title-template",
      "cron-description-template",
      "cron-repo-archived",
      "cron-repo-not-listed",
      "cron-recent-runs",
      "cron-run-outcome",
      "cron-run-commit",
      "cron-run-metrics",
      "github-installation-in-scope",
      "github-installation-not-in-scope",
      "github-installation-broken",
      "github-installation-pinned",
      "phase-methodology-phase",
      "phase-methodology-subagent-type",
    ]) {
      expect(renderHelpTip(id, "x")).toContain(`id="help-${id}"`);
    }
  });
});
