import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  clearScanResult,
  readScanResult,
  type ScanIdentity,
  saveScanResult,
  scanResultPath,
} from "./scan-result";

const ID: ScanIdentity = { repo: "org/repo", prNumber: 7, commitSha: "abc123" };
const SCAN = { status: "unchanged", reason: "none", durationMs: 12 };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scan-result-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const path = () => scanResultPath(root, ID) as string;
const plant = (content: string) => {
  mkdirSync(dirname(path()), { recursive: true });
  writeFileSync(path(), content);
};

describe("scanResultPath", () => {
  it("is keyed by repo, PR number and head commit", () => {
    const paths = [
      ID,
      { ...ID, repo: "org/other" },
      { ...ID, prNumber: 8 },
      { ...ID, commitSha: "def456" },
    ].map((id) => scanResultPath(root, id));
    expect(new Set(paths).size).toBe(4);
    expect(paths[0]?.startsWith(join(root, ".shipwright", "scan-results"))).toBe(true);
  });

  it.each([
    [{ ...ID, repo: "no-slash" }],
    [{ ...ID, repo: "../x/y" }],
    [{ ...ID, prNumber: 0 }],
    [{ ...ID, prNumber: 1.5 }],
    [{ ...ID, commitSha: "../abc" }],
    [{ ...ID, commitSha: "" }],
  ])("is null for the unusable identity %j", (id) => {
    expect(scanResultPath(root, id)).toBeNull();
  });
});

describe("saveScanResult / readScanResult", () => {
  it("round-trips status, reason and duration and stores nothing else", () => {
    saveScanResult(root, ID, {
      ...SCAN,
      rewritten: [{ kind: "body", original: "secret" }],
      review: { body: "secret" },
    } as never);
    expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual({
      ...ID,
      ...SCAN,
    });
    expect(readScanResult(root, ID)).toEqual({ kind: "found", scan: SCAN });
  });

  it("matches the repo name without regard to case", () => {
    saveScanResult(root, { ...ID, repo: "Org/Repo" }, SCAN);
    expect(readScanResult(root, ID).kind).toBe("found");
  });

  it("is absent when nothing was saved for this identity", () => {
    saveScanResult(root, ID, SCAN);
    for (const other of [
      { ...ID, commitSha: "def456" },
      { ...ID, prNumber: 8 },
      { ...ID, repo: "org/other" },
    ])
      expect(readScanResult(root, other)).toEqual({ kind: "absent" });
  });

  it.each([
    ["not JSON", "{nope"],
    ["not an object", "7"],
    ["another commit", JSON.stringify({ ...ID, ...SCAN, commitSha: "zzz" })],
    ["another PR", JSON.stringify({ ...ID, ...SCAN, prNumber: 8 })],
    ["another repo", JSON.stringify({ ...ID, ...SCAN, repo: "org/other" })],
    ["no status", JSON.stringify(ID)],
    ["an oversized status", JSON.stringify({ ...ID, status: "x".repeat(501) })],
  ])("is unreadable when the file holds %s", (_name, content) => {
    plant(content);
    expect(readScanResult(root, ID)).toEqual({ kind: "unreadable" });
  });

  it("drops a reason or duration the task store would reject", () => {
    plant(
      JSON.stringify({
        ...ID,
        status: "error",
        reason: "",
        durationMs: 9e9,
      }),
    );
    expect(readScanResult(root, ID)).toEqual({
      kind: "found",
      scan: { status: "error" },
    });
  });

  it("never throws when the file cannot be written", () => {
    writeFileSync(join(root, ".shipwright"), "a file, not a directory");
    expect(() => saveScanResult(root, ID, SCAN)).not.toThrow();
    expect(() => clearScanResult(root, ID)).not.toThrow();
  });

  it("clearScanResult removes only this identity's file", () => {
    saveScanResult(root, ID, SCAN);
    saveScanResult(root, { ...ID, commitSha: "def456" }, SCAN);
    clearScanResult(root, ID);
    expect(existsSync(path())).toBe(false);
    expect(readScanResult(root, { ...ID, commitSha: "def456" }).kind).toBe(
      "found",
    );
  });
});
