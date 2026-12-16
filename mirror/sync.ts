/**
 * Copies every mirror/images.json entry to GHCR with crane, preserving the
 * manifest-list digest, then verifies the destination digest. Never deletes tags.
 * Auth: crane uses the docker config written by `crane auth login` in the
 * workflow (GITHUB_TOKEN); no Docker Hub credentials are used.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { copyWithRetry, destinationFor, parseManifest } from "./images";

async function crane(...args: string[]): Promise<{ ok: boolean; output: string }> {
  const p = Bun.spawn(["crane", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { ok: (await p.exited) === 0, output: `${out}${err}` };
}

async function main(): Promise<void> {
  const entries = parseManifest(JSON.parse(readFileSync(join(import.meta.dir, "images.json"), "utf8")));
  const failures: string[] = [];
  for (const entry of entries) {
    const dest = destinationFor(entry);
    try {
      await copyWithRetry(() => crane("copy", `${entry.source}@${entry.digest}`, dest));
      let got = "";
      await copyWithRetry(async () => {
        const r = await crane("digest", dest);
        got = r.output.trim();
        return r;
      });
      if (got !== entry.digest) throw new Error(`digest mismatch: expected ${entry.digest}, got ${got}`);
      console.log(`ok   ${dest} ${got}`);
    } catch (e) {
      failures.push(dest);
      console.error(`FAIL ${dest}: ${(e as Error).message}`);
    }
  }
  if (failures.length) {
    console.error(`${failures.length} image(s) failed to mirror`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
