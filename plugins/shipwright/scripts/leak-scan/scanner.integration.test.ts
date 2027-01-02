import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildForms, listTranscripts, scanTranscripts } from "./scanner.ts";

const SECRET_A = "synthetic-alpha-Value-9876543210";
const SECRET_B = "fake/beta+value=zz&yy 424242";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "leak-scan-"));
  mkdirSync(join(dir, "proj"));
  const j = (o: object) => JSON.stringify(o);
  writeFileSync(
    join(dir, "proj", "sess-one.jsonl"),
    [
      j({ sessionId: "sess-one", timestamp: "2026-02-01T00:00:00Z", type: "user", message: "hello" }),
      j({ sessionId: "sess-one", timestamp: "2026-02-01T00:01:00Z", message: { content: [{ type: "tool_result", content: `env: ${SECRET_A}` }] } }),
      j({ sessionId: "sess-one", timestamp: "2026-02-01T00:02:00Z", message: { content: [{ content: `curl ?k=${encodeURIComponent(SECRET_B)}` }] } }),
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "proj", "sess-two.jsonl"),
    `${JSON.stringify({ timestamp: "2026-02-02T00:00:00Z", c: Buffer.from(SECRET_A).toString("base64") })}\n`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("scanTranscripts", () => {
  const secrets = { FAKE_A: SECRET_A, FAKE_B: SECRET_B, SHORT: "abc" };
  const files = () => [join(dir, "proj", "sess-one.jsonl"), join(dir, "proj", "sess-two.jsonl")];

  it("finds all forms across files without leaking values", async () => {
    const f = await scanTranscripts(files(), secrets);
    expect(f.map((x) => [x.envVar, x.sessionId, x.line])).toEqual([
      ["FAKE_A", "sess-one", 2],
      ["FAKE_B", "sess-one", 3],
      ["FAKE_A", "sess-two", 1],
    ]);
    const out = JSON.stringify(f);
    for (const v of [SECRET_A, SECRET_B]) for (const form of buildForms(v)) expect(out).not.toContain(form);
  });

  it("scans a whole transcript directory", async () => {
    const found = listTranscripts(dir);
    expect(found).toEqual(files());
    const f = await scanTranscripts(found, secrets);
    expect(f).toHaveLength(3);
  });

  it("supports incremental per-file offsets", async () => {
    const f = await scanTranscripts(files(), secrets, { startLines: { [files()[0] as string]: 2 } });
    expect(f.map((x) => x.envVar)).toEqual(["FAKE_B", "FAKE_A"]);
  });

  it("supports since timestamp", async () => {
    const f = await scanTranscripts(files(), secrets, { since: "2026-02-01T12:00:00Z" });
    expect(f.map((x) => x.sessionId)).toEqual(["sess-two"]);
  });
});

describe("scanTranscripts with output cut at 80 characters", () => {
  it("finds the cut-off value and the value left next to its name", async () => {
    const own = `k7${randomBytes(70).toString("hex")}`.slice(0, 120);
    const brokered = `q3${randomBytes(70).toString("hex")}`.slice(0, 120);
    // What `env | cut -c1-80` prints.
    const output = [`OWN_TOKEN=${own}`, `GONE_TOKEN=${brokered}`]
      .map((l) => l.slice(0, 80))
      .join("\n");
    const file = join(dir, "proj", "sess-cut.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify({ sessionId: "sess-cut", timestamp: "2026-02-03T00:00:00Z", message: { content: [{ type: "tool_result", content: output }] } })}\n`,
    );
    const f = await scanTranscripts([file], { OWN_TOKEN: own }, { names: ["OWN_TOKEN", "GONE_TOKEN"] });
    expect(f.map((x) => [x.envVar, x.missing, x.byName])).toEqual([
      ["OWN_TOKEN", 50, undefined],
      ["GONE_TOKEN", undefined, true],
    ]);
    const out = JSON.stringify(f);
    for (const v of [own.slice(0, 60), brokered.slice(0, 16)]) expect(out).not.toContain(v);
  });
});

describe("scanTranscripts: a file gone since it was listed", () => {
  it("is passed over, and the others are still scanned", async () => {
    const findings = await scanTranscripts(
      [join(dir, "proj", "gone.jsonl"), join(dir, "proj", "sess-two.jsonl")],
      { FAKE_A: SECRET_A },
    );
    expect(findings.map((f) => f.sessionId)).toEqual(["sess-two"]);
  });
});
