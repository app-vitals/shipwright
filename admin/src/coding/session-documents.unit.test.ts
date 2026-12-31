/**
 * admin/src/coding/session-documents.unit.test.ts
 * Unit tests for the pure document-link, rendering and Mine/All helpers.
 */

import { describe, expect, it } from "bun:test";
import {
  documentLink,
  renderDocumentsBlock,
  renderOwnerSwitch,
  resolveOwnerView,
  type SessionDocument,
} from "./session-documents.ts";

function doc(overrides: Partial<SessionDocument> = {}): SessionDocument {
  return {
    kind: "spec",
    repo: "org/home",
    path: "planning/s/SPEC-0001.md",
    prUrl: null,
    prState: null,
    ...overrides,
  };
}

const FILE = "https://github.com/org/home/blob/main/planning/s/SPEC-0001.md";
const PR = "https://github.com/org/home/pull/3";

describe("documentLink", () => {
  it("links merged to the file on main", () => {
    expect(documentLink(doc({ prState: "merged", prUrl: PR }))).toBe(FILE);
  });

  it("links to the file on main when there is no PR info", () => {
    expect(documentLink(doc())).toBe(FILE);
  });

  it("links an open PR document to the PR", () => {
    expect(documentLink(doc({ prState: "open", prUrl: PR }))).toBe(PR);
  });

  it("does not link a closed PR document", () => {
    expect(documentLink(doc({ prState: "closed", prUrl: PR }))).toBeNull();
  });

  it("returns null for an open document with a non-http or missing prUrl", () => {
    expect(
      documentLink(doc({ prState: "open", prUrl: "javascript:alert(1)" })),
    ).toBeNull();
    expect(documentLink(doc({ prState: "open" }))).toBeNull();
  });
});

describe("renderDocumentsBlock", () => {
  it("renders exactly Kind, Path and PR status columns", () => {
    const html = renderDocumentsBlock([doc()]);
    expect(html).toContain('id="session-documents"');
    expect(html).toMatch(
      /<tr><th>Kind[\s\S]*?<\/th><th>Path<\/th><th>PR status[\s\S]*?<\/th><\/tr>/,
    );
    expect(html).not.toMatch(/Owner|Planned|Link<|State/);
  });

  it("shows kind badge, path link and merged badge", () => {
    const html = renderDocumentsBlock([
      doc({ kind: "plan", prState: "merged" }),
    ]);
    expect(html).toContain('<span class="badge badge-gray">plan</span>');
    expect(html).toContain(`href="${FILE}"`);
    expect(html).toContain(">planning/s/SPEC-0001.md</a>");
    expect(html).toContain('<span class="badge badge-green">merged</span>');
  });

  it("links open to the PR with an open badge", () => {
    const html = renderDocumentsBlock([doc({ prState: "open", prUrl: PR })]);
    expect(html).toContain(`href="${PR}"`);
    expect(html).not.toContain(FILE);
    expect(html).toContain('badge-blue">open');
  });

  it("renders closed as plain text with a closed badge", () => {
    const html = renderDocumentsBlock([doc({ prState: "closed", prUrl: PR })]);
    // Only the help tooltips' "Learn more" links remain; the path is plain text.
    expect(html).not.toContain(`href="${FILE}"`);
    expect(html).not.toContain('rel="noopener noreferrer"');
    expect(html).toContain("planning/s/SPEC-0001.md");
    expect(html).toContain('badge-red">closed');
  });

  it("renders no PR badge when prState is null", () => {
    const html = renderDocumentsBlock([doc()]);
    expect(html).toContain(`href="${FILE}"`);
    expect(html).not.toMatch(/badge-(green|blue|red)/);
  });

  it("escapes the path", () => {
    const html = renderDocumentsBlock([doc({ path: "a/<script>.md" })]);
    expect(html).not.toContain("<script>");
  });

  it("escapes an open document's prUrl", () => {
    const html = renderDocumentsBlock([
      doc({ prState: "open", prUrl: `${PR}"><script>xss()</script>` }),
    ]);
    expect(html).not.toContain("<script>");
    expect(html).toContain(
      `href="${PR}&quot;&gt;&lt;script&gt;xss()&lt;/script&gt;"`,
    );
  });

  it("is empty with no documents", () => {
    expect(renderDocumentsBlock([])).toBe("");
    expect(renderDocumentsBlock(undefined)).toBe("");
  });
});

describe("resolveOwnerView (ownerId filter mapping)", () => {
  const me = "mem_me";

  it("defaults to mine (the user's id) when the user owns sessions", () => {
    expect(resolveOwnerView(undefined, me, true)).toEqual({
      mode: "mine",
      owner: me,
    });
  });

  it("defaults to all when the user owns nothing", () => {
    expect(resolveOwnerView(undefined, me, false)).toEqual({ mode: "all" });
  });

  it("defaults to all when the user's id is unknown", () => {
    expect(resolveOwnerView(undefined, null, true)).toEqual({ mode: "all" });
    expect(resolveOwnerView(undefined, "", true)).toEqual({ mode: "all" });
  });

  it("treats empty and 'all' as an explicit All", () => {
    expect(resolveOwnerView("", me, true)).toEqual({ mode: "all" });
    expect(resolveOwnerView("all", me, true)).toEqual({ mode: "all" });
  });

  it("treats owner=<my id> as mine", () => {
    expect(resolveOwnerView(me, me, false).mode).toBe("mine");
  });

  it("treats another id as a specific owner filter", () => {
    expect(resolveOwnerView("mem_other", me, true)).toEqual({
      mode: "owner",
      owner: "mem_other",
    });
    expect(resolveOwnerView("mem_other", null, true)).toEqual({
      mode: "owner",
      owner: "mem_other",
    });
  });
});

describe("renderOwnerSwitch", () => {
  const url = (o: string) => `/x?owner=${encodeURIComponent(o)}`;

  it("links Mine by id and labels a specific owner by email, never the id", () => {
    const html = renderOwnerSwitch(
      { mode: "owner", owner: "mem_other" },
      "mem_me",
      url,
      "other@example.com",
    );
    expect(html).toContain("/x?owner=mem_me");
    expect(html).toContain("Owner: other@example.com");
    expect(html).not.toContain("Owner: mem_other");
  });

  it("labels an unresolved owner 'unknown owner' and hides Mine without an id", () => {
    const html = renderOwnerSwitch(
      { mode: "owner", owner: "mem_gone" },
      null,
      url,
    );
    expect(html).toContain("Owner: unknown owner");
    expect(html).not.toContain(">Mine<");
  });
});
