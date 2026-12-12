import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Behaviour test for the plan-session.md Step 0.5 planning-lock acquire block
 * (the only lock call left: the plan POST releases it). The block is extracted
 * verbatim and run with a `curl` shim.
 */

const MD = readFileSync(join(import.meta.dir, "plan-session.md"), "utf-8");

function extractBlock(marker: string): string {
  const start = MD.indexOf(`\`\`\`bash\n# ${marker}`);
  expect(start).toBeGreaterThan(-1);
  const bodyStart = start + "```bash\n".length;
  return MD.slice(bodyStart, MD.indexOf("\n```", bodyStart));
}

// curl shim: logs "METHOD URL", answers with $CURL_CODE and body $CURL_BODY.
const CURL_SHIM = `#!/bin/bash
OUT=""; M="GET"
while [ $# -gt 0 ]; do
  case "$1" in -o) OUT="$2"; shift ;; -X) M="$2"; shift ;; -w) shift ;; http*) U="$1" ;; esac
  shift
done
echo "$M $U" >> "$CURL_LOG"
[ -n "$OUT" ] && [ "$OUT" != /dev/null ] && printf '%s' "$CURL_BODY" > "$OUT"
printf '%s' "$CURL_CODE"
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plan-lock-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "curl"), CURL_SHIM);
  chmodSync(join(dir, "bin", "curl"), 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runLock(code: string, body = "{}", accountQuery = "") {
  const script = extractBlock("plan-lock")
    .replace('SESSION="{session}"', 'SESSION="s"')
    .replace(
      'ACCOUNT_QUERY="{account-query}"',
      `ACCOUNT_QUERY="${accountQuery}"`,
    );
  const log = join(dir, "curl.log");
  const r = Bun.spawnSync(["bash", "-c", script], {
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      CURL_LOG: log,
      CURL_CODE: code,
      CURL_BODY: body,
      SHIPWRIGHT_TASK_STORE_URL: "http://store",
      SHIPWRIGHT_TASK_STORE_TOKEN: "t",
    },
  });
  let calls = "";
  try {
    calls = readFileSync(log, "utf-8");
  } catch {}
  return { code: r.exitCode, out: r.stdout.toString(), calls };
}

describe("plan-session.md Step 0.5 planning lock acquire (behaviour)", () => {
  it("a held lock reports the holder and time and never issues a release", () => {
    const r = runLock(
      "409",
      '{"holder":"agent-9","acquiredAt":"2026-11-17T10:00:00.000Z","expiresAt":"2026-11-17T10:15:00.000Z"}',
    );
    expect(r.out).toContain("PLAN_LOCK=held");
    expect(r.out).toContain("agent-9");
    expect(r.out).toContain("2026-11-17T10:00:00.000Z");
    expect(r.calls).not.toContain("DELETE");
  });

  it("acquires on 200 and prints the holder to send with the plan POST", () => {
    const r = runLock("200", '{"holder":"agent-1"}');
    expect(r.out).toContain("PLAN_LOCK=acquired");
    expect(r.out).toContain("PLAN_LOCK_HOLDER=agent-1");
    expect(r.calls.trim()).toBe("POST http://store/sessions/s/lock");
  });

  it("sends the Step 0.1a account as ?accountId= when one is set (multi-account-3.2)", () => {
    const r = runLock("200", '{"holder":"agent-1"}', "?accountId=acme-a");
    expect(r.calls.trim()).toBe(
      "POST http://store/sessions/s/lock?accountId=acme-a",
    );
  });

  it("a 422 (slug in several accounts) stops and lists the accounts to choose from", () => {
    const r = runLock(
      "422",
      '{"error":"session \'s\' exists in several accounts","reason":"session_in_several_accounts","accountIds":["acme-a","acme-b"]}',
    );
    expect(r.out).toContain("PLAN_LOCK=account_unclear");
    expect(r.out).toContain("acme-a, acme-b");
    expect(r.out).not.toContain("PLAN_LOCK_HOLDER");
  });

  it("a missing session row or unavailable endpoint never blocks and yields no holder", () => {
    for (const code of ["404", "500"]) {
      const r = runLock(code);
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("PLAN_LOCK_HOLDER");
      expect(r.out).toContain("planning without a lock");
    }
  });
});
