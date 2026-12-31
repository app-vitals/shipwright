import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  RecordExistsError,
  recordPath,
  type UnitRecord,
  writeRecord,
} from "./record.ts";
import { tempDir } from "./test-plugin.ts";

const scratch = tempDir();
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let results: string;
let count = 0;
beforeEach(() => {
  results = join(scratch, `results-${count++}`);
});

const KEY = {
  runId: "run-1",
  caseId: "case-001",
  reviewerId: "code-reviewer",
  model: "sonnet",
  repetition: 1,
};
const record = (over: Partial<UnitRecord> = {}): UnitRecord => ({
  ...KEY,
  setId: "demo",
  setHash: "sha256:00",
  reportedModel: "claude-example-0",
  status: "ok",
  rawResponse: "{}",
  error: null,
  promptVersion: "sha256:11",
  usage: null,
  costUsd: null,
  spendComplete: false,
  wallTimeMs: 1,
  versions: { harness: "1", plugin: null, client: "2" },
  attempts: [],
  ...over,
});

describe("writeRecord", () => {
  test("writes the record and leaves nothing else behind", () => {
    const path = writeRecord(results, record());
    expect(path).toBe(recordPath(results, KEY));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(record());
    expect(readdirSync(join(results, "run-1"))).toHaveLength(1);
  });

  test("never overwrites a record", () => {
    const path = writeRecord(results, record());
    const before = readFileSync(path);
    expect(() => writeRecord(results, record({ status: "failed" }))).toThrow(
      RecordExistsError,
    );
    expect(readFileSync(path)).toEqual(before);
    expect(readdirSync(join(results, "run-1"))).toHaveLength(1);
  });

  test("leaves the files of an earlier run as they are", () => {
    const first = writeRecord(results, record());
    const before = readFileSync(first);
    writeRecord(results, record({ runId: "run-2", status: "failed" }));
    expect(readFileSync(first)).toEqual(before);
  });
});
