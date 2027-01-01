import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { maskValue } from "./classify.ts";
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
  it("takes the program and host from the command whose output held the value", () => {
    const command = "curl https://api.example.com/x";
    const text = [
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command } }] } }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: SECRET }] } }),
    ].join("\n");
    const found = scanLines(text, { secrets, file: "f.jsonl" });
    expect(found.map((f) => f.seen)).toEqual([{ program: "curl", hosts: ["api.example.com"] }]);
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

/** A generated value of `length` characters that looks like a key. */
const generated = (length: number) =>
  `k7${randomBytes(length).toString("hex")}`.slice(0, length);

describe("cut-off pieces of own values", () => {
  const scan = (value: string, text: string) =>
    scanLines(line({ sessionId: "s", c: text }), {
      secrets: { FAKE_TOKEN: value },
      file: "f.jsonl",
    });

  it("reports a piece of half the value and records what is missing", () => {
    const value = generated(100);
    const f = scan(value, `out ${value.slice(0, 80)} end`);
    expect(f.map((x) => [x.envVar, x.missing])).toEqual([["FAKE_TOKEN", 20]]);
    expect(f[0]?.last4).toBe(value.slice(76, 80));
    expect(f[0]?.fingerprint).toBe(maskValue(value.slice(0, 80)).fingerprint);
    expect(JSON.stringify(f)).not.toContain(value.slice(0, 50));
  });

  it("finds a piece from any offset, at the limit and not below it", () => {
    for (const length of [20, 32, 41, 100, 257]) {
      const value = generated(length);
      const min = Math.max(16, Math.ceil(length / 2));
      for (let at = 0; at + min <= length; at++) {
        const f = scan(value, `"${value.slice(at, at + min)}"`);
        expect([length, at, f.map((x) => x.missing)]).toEqual([length, at, [length - min]]);
        expect(scan(value, `"${value.slice(at, at + min - 1)}"`)).toEqual([]);
      }
    }
  });

  it("needs 16 characters even when that is more than half", () => {
    const value = generated(24);
    expect(scan(value, value.slice(0, 15))).toEqual([]);
    expect(scan(value, value.slice(0, 16))).toHaveLength(1);
    expect(scan(generated(15), "x")).toEqual([]);
  });

  it("reports a complete match as complete only", () => {
    const value = generated(40);
    const f = scan(value, `${value.slice(0, 30)} then ${value}`);
    expect(f).toHaveLength(1);
    expect(f[0]?.missing).toBeUndefined();
  });

  it("finds a piece in escaped JSON", () => {
    // The transcript line escapes the line breaks of the key file.
    const armor = (w: string) => `-----${w} PRIVATE KEY-----`;
    const body = `${generated(64)}\n${generated(64)}\n${generated(20)}`;
    const value = `${armor("BEGIN")}\n${body}\n${armor("END")}\n`;
    expect(scan(value, body.slice(0, 100)).map((x) => x.missing)).toEqual([
      value.length - 100,
    ]);
    expect(scan(value, `${armor("BEGIN")}\n${body.slice(0, 60)}`)).toEqual([]);
    const key = generated(40);
    const inner = JSON.stringify(JSON.stringify({ k: key.slice(0, 30) }));
    expect(scan(key, inner).map((x) => x.missing)).toEqual([10]);
  });

  it("looks only for the secret part of a compound value", () => {
    const password = generated(24);
    for (const [before, after] of [
      ["postgres://app:", "@db.internal.example.org:5432/service_db?sslmode=require"],
      ["administrator:", ""],
      ["https://hooks.example.org/services/T0A1/B0C2/", ""],
    ] as const) {
      const value = `${before}${password}${after}`;
      const masked = `${before}****${after}`;
      expect([value, scan(value, masked)]).toEqual([value, []]);
      const f = scan(value, `${before}${password.slice(0, 16)}`);
      expect(f.map((x) => x.missing)).toEqual([value.length - 16]);
      expect(f[0]?.last4).toBe(password.slice(12, 16));
    }
  });

  it("finds a piece of a long base64 key with a slash near its end", () => {
    const value = `${generated(35)}/${generated(4)}`;
    const f = scan(value, value.slice(0, 30));
    expect(f.map((x) => x.missing)).toEqual([10]);
  });

  it("reports no piece of a value whose secret cannot be isolated", () => {
    const password = generated(40);
    const user = "administrator-of-the-service-database";
    for (const value of [
      `Server=db.internal.example.org;User=app;Password=${password}`,
      `postgres://${user}:pw7Qz9x@db.internal.example.org/app`,
      Buffer.from(`${user}:${password}`).toString("base64"),
    ]) {
      expect(scan(value, value)).toHaveLength(1);
      expect([value, scan(value, value.slice(0, -4))]).toEqual([value, []]);
      expect([value, scan(value, value.slice(4))]).toEqual([value, []]);
    }
  });

  it("does not report what two values share when one of them is complete", () => {
    const shared = generated(40);
    const a = `${shared}${generated(20)}`;
    const f = scanLines(line({ c: a }), {
      secrets: { A_TOKEN: a, B_TOKEN: `${shared}${generated(20)}` },
      file: "f.jsonl",
    });
    expect(f.map((x) => x.envVar)).toEqual(["A_TOKEN"]);
  });
});

describe("values next to a known credential name", () => {
  const scan = (obj: object, secrets: Record<string, string> = {}) =>
    scanLines(line({ sessionId: "s", ...obj }), {
      secrets,
      names: ["FAKE_TOKEN", "OTHER_KEY"],
      file: "f.jsonl",
    });
  const found = (text: string) => scan({ c: text }).map((x) => [x.envVar, x.byName]);
  // 12 distinct characters first, so that every cut of it looks random.
  const value = `k7mQ2xR9vT4z${randomBytes(10).toString("hex")}`;
  const hit: [string, true | undefined][] = [["FAKE_TOKEN", true]];

  it("reads assignments, JSON pairs and escaped JSON", () => {
    for (const text of [
      `FAKE_TOKEN=${value}`,
      `export FAKE_TOKEN="${value}"`,
      `FAKE_TOKEN='${value}'`,
      `"FAKE_TOKEN": "${value}"`,
      `{"FAKE_TOKEN":"${value}"}`,
      JSON.stringify(JSON.stringify({ FAKE_TOKEN: value })),
    ])
      expect([text, found(text)]).toEqual([text, hit]);
    expect(scan({ env: { FAKE_TOKEN: value } })).toHaveLength(1);
  });

  it("reads a name after an escaped line break or tab", () => {
    for (const gap of ["\n", "\r\n", "\t"]) {
      const dump = `HOME=/root${gap}FAKE_TOKEN=${value}${gap}LANG=C`;
      const once = JSON.stringify({ stdout: dump });
      for (const text of [once, JSON.stringify(once)])
        expect([text, found(text)]).toEqual([text, hit]);
      const longer = JSON.stringify(`A=1${gap}NOT_FAKE_TOKEN=${value}`);
      expect([longer, found(longer)]).toEqual([longer, []]);
    }
  });

  it("leaves the mark of a cut out of an older key", () => {
    for (const mark of ["...", "***", "\u2026"]) {
      const f = scan({ c: `FAKE_TOKEN=${value}${mark}` });
      expect([mark, f.map((x) => x.last4)]).toEqual([mark, [value.slice(-4)]]);
      expect(f[0]?.fingerprint).toBe(maskValue(value).fingerprint as string);
      // Too short, or masked, once the mark is set aside.
      expect(found(`FAKE_TOKEN=${value.slice(0, 19)}${mark}`)).toEqual([]);
      const masked = `sk-ant-api03-${value.slice(0, 8)}${mark}`;
      expect([masked, found(`FAKE_TOKEN=${masked}`)]).toEqual([masked, []]);
    }
  });

  it("reads the whole of a value with key punctuation", () => {
    const part = () => generated(14);
    for (const v of [
      `tok_live-${value}_${part()}-${part()}`,
      `${value}+${part()}/${part()}==`,
    ])
      for (const text of [`FAKE_TOKEN=${v}`, `"FAKE_TOKEN": "${v}"`]) {
        const f = scan({ c: text });
        expect([text, f.map((x) => [x.envVar, x.byName])]).toEqual([text, hit]);
        expect(f[0]?.fingerprint).toBe(maskValue(v).fingerprint as string);
      }
  });

  it("records a mask and never the value", () => {
    const f = scan({ c: `FAKE_TOKEN=${value}` });
    expect(f[0]?.last4).toBe(value.slice(-4));
    expect(f[0]?.fingerprint).toBe(maskValue(value).fingerprint);
    expect(JSON.stringify(f)).not.toContain(value.slice(0, 16));
  });

  it("hands each found value to the caller", () => {
    const seen: string[] = [];
    scanLines(line({ c: `FAKE_TOKEN=${value}` }), {
      secrets: {},
      names: ["FAKE_TOKEN"],
      file: "f.jsonl",
      onNameValue: (v) => seen.push(v),
    });
    expect(seen).toEqual([value]);
  });

  it("needs 20 characters and a known name", () => {
    expect(found(`FAKE_TOKEN=${value.slice(0, 19)}`)).toEqual([]);
    expect(found(`FAKE_TOKEN=${value.slice(0, 20)}`)).toEqual(hit);
    expect(found(`UNKNOWN_TOKEN=${value}`)).toEqual([]);
    expect(found(`NOT_FAKE_TOKEN=${value}`)).toEqual([]);
    expect(found(`FAKE_TOKEN ${value}`)).toEqual([]);
  });

  it("ignores placeholders, references, paths, URLs and identifiers", () => {
    for (const v of [
      "change-me",
      "change-me-change-me-change-me",
      "broker-managed",
      "broker-managed:some-organisation-name",
      "<your-token-goes-here-123>",
      "${OTHER_TOKEN_VARIABLE_NAME_1}",
      "$OTHER_TOKEN_VARIABLE_NAME_1",
      `${value.slice(0, 4)}****************${value.slice(-4)}`,
      `${value.slice(0, 4)}...${value.slice(-4)}xxxxxxxxxxxx`,
      "process.env.FAKE_TOKEN_V2_VALUE",
      "/var/run/secrets/app1/token2file",
      "./config/local2/token.json",
      "https://svc.test/v1/tokens/abc123",
      "my_service_token_v2_for_staging",
      "aaaaaaaaaaaaaaaaaaaaaaaa1",
      "getTokenFromTheSecretStore",
      `fake-${value}`,
    ])
      expect([v, found(`FAKE_TOKEN=${v}`)]).toEqual([v, []]);
  });

  it("leaves the current value, and pieces of it, to the value match", () => {
    const current = generated(100);
    const secrets = { FAKE_TOKEN: current };
    const of = (v: string) =>
      scan({ c: `FAKE_TOKEN=${v}` }, secrets).map((x) => [x.missing, x.byName]);
    expect(of(current)).toEqual([[undefined, undefined]]);
    expect(of(`${current}.`)).toEqual([[undefined, undefined]]);
    expect(of(current.slice(0, 80))).toEqual([[20, undefined]]);
    expect(of(current.slice(0, 30))).toEqual([]);
    for (const mark of ["...", "***", "\u2026", "\u2022\u2022\u2022"])
      for (const cut of [
        `${current.slice(0, 30)}${mark}`,
        `${mark}${current.slice(-30)}`,
        `${current.slice(0, 20)}${mark}${current.slice(-20)}`,
      ]) {
        expect([cut, of(cut)]).toEqual([cut, []]);
        expect(scan({ env: { FAKE_TOKEN: cut } }, secrets)).toEqual([]);
      }
    expect(of(Buffer.from(current).toString("base64"))).toEqual([[undefined, undefined]]);
    // Nor is a piece of a value that has no reportable pieces an older key.
    const compound = `Server=db7.q4.example.org;Password=${current}`;
    expect(
      scan({ c: `FAKE_TOKEN=x${current.slice(0, 80)}` }, { FAKE_TOKEN: compound }),
    ).toEqual([]);
    // A different value is an older key.
    expect(of(value)).toEqual([[undefined, true]]);
    // Another variable's value is reported under its owner only.
    expect(
      scan({ c: `OTHER_KEY=${current}` }, secrets).map((x) => x.envVar),
    ).toEqual(["FAKE_TOKEN"]);
  });
});
