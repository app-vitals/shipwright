import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnvFile } from "./run-with-env-file.ts";

describe("parseEnvFile", () => {
  test("parses valid lines, blanks and comments", () => {
    expect(
      parseEnvFile("# c\n\nPREVIEW_A=http://127.0.0.1:1\r\n_B2=x=y\nEMPTY=\n"),
    ).toEqual({ PREVIEW_A: "http://127.0.0.1:1", _B2: "x=y", EMPTY: "" });
  });

  test("takes hostile values literally", () => {
    const v = "$(id) `id` ; rm -rf / $HOME \"q\" 'q'";
    expect(parseEnvFile(`PREVIEW_X=${v}\n`)).toEqual({ PREVIEW_X: v });
  });

  test("rejects bad keys", () => {
    for (const bad of ["lower=1", "1A=1", "A-B=1", "A B=1", "export A=1", "=1"]) {
      expect(() => parseEnvFile(`${bad}\n`)).toThrow(/invalid key/);
    }
  });

  test("rejects lines without '=' (e.g. newline-injected commands)", () => {
    expect(() => parseEnvFile("A=1\nrm -rf /\n")).toThrow(/expected KEY=value/);
  });

  test("rejects NUL in value", () => {
    expect(() => parseEnvFile("A=1\0\n")).toThrow(/NUL/);
  });
});

describe("run-with-env-file CLI", () => {
  const script = join(import.meta.dir, "run-with-env-file.ts");
  const run = (file: string, extra: Record<string, string> = {}) =>
    Bun.spawnSync(
      ["bun", script, file, "--", "sh", "-c", 'printf "%s|%s" "$PREVIEW_X" "$PREVIEW_Y"'],
      { env: { ...process.env, ...extra }, stdout: "pipe", stderr: "pipe" },
    );

  test("exports file values literally without executing them", () => {
    const dir = mkdtempSync(join(tmpdir(), "rwef-"));
    const marker = join(dir, "pwned");
    const f = join(dir, "e.env");
    writeFileSync(f, `PREVIEW_X=$(touch ${marker})\`touch ${marker}\`;touch ${marker}\nPREVIEW_Y=ok\n`);
    const r = run(f);
    expect(r.stdout.toString()).toBe(`$(touch ${marker})\`touch ${marker}\`;touch ${marker}|ok`);
    expect(Bun.file(marker).size).toBe(0);
  });

  test("empty path keeps already-exported variables", () => {
    const r = run("", { PREVIEW_X: "a", PREVIEW_Y: "b" });
    expect(r.stdout.toString()).toBe("a|b");
  });

  test("invalid file exits non-zero without running the command", () => {
    const f = join(mkdtempSync(join(tmpdir(), "rwef-")), "bad.env");
    writeFileSync(f, "oops\n");
    const r = run(f);
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toBe("");
  });
});
