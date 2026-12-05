import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
