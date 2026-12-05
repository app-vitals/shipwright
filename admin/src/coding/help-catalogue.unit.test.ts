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
