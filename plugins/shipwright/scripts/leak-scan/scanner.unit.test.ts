import { describe, expect, it } from "bun:test";
import {
  MIN_SECRET_LENGTH,
  buildForms,
  isScannableSecret,
  scanLines,
} from "./scanner.ts";

const SECRET = "synthetic-Secret_Value-0123456789";
const SPECIAL = "fake/secret+value=abc&def 12345";
const b64 = (s: string) => Buffer.from(s).toString("base64");
const line = (o: object) => JSON.stringify(o);

describe("isScannableSecret", () => {
  it("rejects short values", () => {
    expect(isScannableSecret("a1b2c3d")).toBe(false);
    expect(isScannableSecret("a1b2c3d4".slice(0, MIN_SECRET_LENGTH))).toBe(true);
  });
  it("rejects low-entropy values", () => {
    expect(isScannableSecret("aaaaaaaaaaaaaaaa")).toBe(false);
    expect(isScannableSecret("abababababababab")).toBe(false);
  });
});

describe("buildForms", () => {
  it("includes raw, base64 and url-encoded forms", () => {
    const forms = buildForms(SPECIAL);
    expect(forms).toContain(SPECIAL);
    expect(forms).toContain(b64(SPECIAL));
    expect(forms).toContain(encodeURIComponent(SPECIAL));
  });
});

describe("scanLines", () => {
  const secrets = { FAKE_TOKEN: SECRET };
  it("finds raw match in nested tool-result strings", () => {
    const l = line({
      sessionId: "s1",
      timestamp: "2026-01-01T00:00:00Z",
      message: { content: [{ type: "tool_result", content: `out ${SECRET} end` }] },
    });
    const f = scanLines(l, { secrets, file: "/t/a.jsonl" });
    expect(f).toEqual([
      { envVar: "FAKE_TOKEN", sessionId: "s1", file: "/t/a.jsonl", line: 1, timestamp: "2026-01-01T00:00:00Z", source: "tool output" },
    ]);
  });
  it("finds base64 form", () => {
    const l = line({ sessionId: "s", content: `x ${b64(SECRET)} y` });
    expect(scanLines(l, { secrets, file: "f.jsonl" })).toHaveLength(1);
  });
  it("finds url-encoded form (JSON escaping safe)", () => {
    const sec = { FAKE_TOKEN: SPECIAL };
    const l = line({ sessionId: "s", content: `?k=${encodeURIComponent(SPECIAL)}` });
    expect(scanLines(l, { secrets: sec, file: "f.jsonl" })).toHaveLength(1);
  });
  it("finds raw value whose JSON encoding differs", () => {
    const sec = { FAKE_TOKEN: 'quote"and\\slash-12345' };
    const l = line({ sessionId: "s", content: `v=${sec.FAKE_TOKEN}` });
    expect(scanLines(l, { secrets: sec, file: "f.jsonl" })).toHaveLength(1);
  });
  it("falls back to filename stem for sessionId and null timestamp", () => {
    const f = scanLines(line({ c: SECRET }), { secrets, file: "/d/abc-123.jsonl" });
    expect(f[0]?.sessionId).toBe("abc-123");
    expect(f[0]?.timestamp).toBeNull();
  });
  it("never leaks value or encodings in findings", () => {
    const l = line({ sessionId: "s", c: `${SECRET} ${b64(SECRET)}` });
    const out = JSON.stringify(scanLines(l, { secrets, file: "f.jsonl" }));
    for (const form of buildForms(SECRET)) expect(out).not.toContain(form);
  });
  it("skips short and low-entropy values", () => {
    const l = line({ sessionId: "s", c: "short aaaaaaaaaaaa abc1234" });
    expect(scanLines(l, { secrets: { A: "abc1234", B: "aaaaaaaaaaaa" }, file: "f.jsonl" })).toEqual([]);
  });
  it("honors startLine offset and since timestamp", () => {
    const l1 = line({ sessionId: "s", timestamp: "2026-01-01T00:00:00Z", c: SECRET });
    const l2 = line({ sessionId: "s", timestamp: "2026-01-02T00:00:00Z", c: SECRET });
    const text = `${l1}\n${l2}\n`;
    expect(scanLines(text, { secrets, file: "f.jsonl" }).map((x) => x.line)).toEqual([1, 2]);
    expect(scanLines(text, { secrets, file: "f.jsonl", afterLine: 1 }).map((x) => x.line)).toEqual([2]);
    expect(scanLines(text, { secrets, file: "f.jsonl", since: "2026-01-01T12:00:00Z" }).map((x) => x.line)).toEqual([2]);
  });
  it("times an untimestamped line by the next, else the previous, timestamped line", () => {
    const at = (day: number) => line({ timestamp: `2026-01-0${day}T00:00:00Z` });
    const hit = line({ c: SECRET });
    const text = [hit, at(1), hit, at(3), hit].join("\n");
    const all = scanLines(text, { secrets, file: "f.jsonl" });
    expect(all.map((x) => [x.line, x.timestamp?.slice(8, 10)])).toEqual([
      [1, "01"],
      [3, "03"],
      [5, "03"],
    ]);
    const recent = scanLines(text, { secrets, file: "f.jsonl", since: "2026-01-02T00:00:00Z" });
    expect(recent.map((x) => x.line)).toEqual([3, 5]);
    // The trailing line is not reported again once the window has passed it.
    expect(scanLines(text, { secrets, file: "f.jsonl", since: "2026-01-04T00:00:00Z" })).toEqual([]);
  });
  it("names the command whose output held the value", () => {
    const text = [
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: SECRET }] } }),
    ].join("\n");
    expect(scanLines(text, { secrets, file: "f.jsonl" })[0]?.source).toBe("command output");
  });
  it("handles malformed lines via raw match", () => {
    expect(scanLines(`not json ${SECRET}`, { secrets, file: "f.jsonl" })).toHaveLength(1);
  });
});

describe("nested base64", () => {
  it("finds base64 inside a nested tool_result", () => {
    const secret = "synthetic-nested-Value-123456";
    const line = JSON.stringify({
      sessionId: "s",
      message: { content: [{ type: "tool_result", content: [{ text: Buffer.from(secret).toString("base64") }] }] },
    });
    const f = scanLines(line, { secrets: { K: secret }, file: "x.jsonl" });
    expect(f.map((x) => x.envVar)).toEqual(["K"]);
  });
});
