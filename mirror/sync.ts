/**
 * Copies every mirror/images.json entry to GHCR with crane, preserving the
 * manifest-list digest, then verifies the destination digest. Never deletes tags.
 * Auth: crane uses the docker config written by `crane auth login` in the
 * workflow (GITHUB_TOKEN); no Docker Hub credentials are used.
 * Set MIRROR_PR_HEAD_MANIFEST for PR mode (see mirror-images.yml).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changedEntries, parseManifest, syncAll } from "./images";

async function crane(...args: string[]): Promise<{ ok: boolean; output: string }> {
  const p = Bun.spawn(["crane", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { ok: (await p.exited) === 0, output: `${out}${err}` };
}

function load(path: string) {
  return parseManifest(JSON.parse(readFileSync(path, "utf8")));
}

async function main(): Promise<void> {
  const manifest = join(import.meta.dir, "images.json");
  // PR mode (MIRROR_PR_HEAD_MANIFEST set): copy only entries whose digest differs
  // from the checked-out base manifest, by digest, never moving a live tag.
  const headManifest = process.env.MIRROR_PR_HEAD_MANIFEST;
  const prMode = Boolean(headManifest);
  const entries = prMode ? changedEntries(load(manifest), load(headManifest as string)) : load(manifest);
  if (prMode) console.log(`PR mode: ${entries.length} changed entr${entries.length === 1 ? "y" : "ies"}`);
  const failures = await syncAll(entries, crane, { digestOnly: prMode });
  if (failures.length) {
    console.error(`${failures.length} image(s) failed to mirror`);
    process.exit(1);
  }
}

if (import.meta.main) await main();
