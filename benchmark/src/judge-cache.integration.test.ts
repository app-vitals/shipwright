import { afterAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileCache, judgeKey } from "./judge-cache.ts";
import { tempDir } from "./test-plugin.ts";

const scratch = realpathSync(tempDir());
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const identity = { version: "1", model: "m", promptHash: "h" };
const entry = {
  decision: "yes" as const,
  reportedModel: "model-reported",
  costUsd: 0.5,
};

describe("fileCache", () => {
  it("keeps decisions across openings", async () => {
    const dir = join(scratch, "cache");
    const key = judgeKey(identity, "prompt");
    const cache = await fileCache(dir);
    expect(cache.get(key)).toBeNull();
    cache.set(key, entry);
    expect((await fileCache(dir)).get(key)).toEqual(entry);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("reads a damaged entry as absent", async () => {
    const dir = join(scratch, "damaged");
    const key = judgeKey(identity, "prompt");
    const cache = await fileCache(dir);
    cache.set(key, entry);
    const [name] = readdirSync(dir) as [string];
    for (const text of ["{", '{"decision":"maybe"}']) {
      writeFileSync(join(dir, name), text);
      expect(cache.get(key)).toBeNull();
    }
  });

  it("refuses a folder that git does not ignore", async () => {
    const dir = resolve(import.meta.dir, "judge-cache-here");
    await expect(fileCache(dir)).rejects.toThrow("git");
  });

  it("refuses an ignored folder that holds a tracked file", async () => {
    const repo = join(scratch, "repo");
    const dir = join(repo, "ignored");
    mkdirSync(dir, { recursive: true });
    const git = (...args: string[]) =>
      expect(
        Bun.spawnSync(["git", "-C", repo, ...args], {
          env: { ...process.env },
        }).exitCode,
      ).toBe(0);
    git("init", "--quiet", "--template=");
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    writeFileSync(join(dir, "entry.json"), "{}\n");
    git("add", "--force", "ignored/entry.json");
    await expect(fileCache(dir)).rejects.toThrow("git tracks");
  });
});

describe("judgeKey", () => {
  it("differs with the judge and with the prompt", () => {
    const keys = [
      judgeKey(identity, "p"),
      judgeKey(identity, "q"),
      judgeKey({ ...identity, model: "n" }, "p"),
      judgeKey({ ...identity, promptHash: "i" }, "p"),
      judgeKey({ ...identity, version: "2" }, "p"),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
