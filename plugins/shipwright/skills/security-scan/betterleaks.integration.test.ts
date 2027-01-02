import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { githubToken } from "../../scripts/leak-scan/github-token.fixture.ts";

// Runs the commands as the skills give them, against a throwaway repo.
const SKILLS = join(import.meta.dir, "..");
/** The first bash block of a skill that holds every one of `marks`. */
function command(skill: string, ...marks: string[]): string {
  const text = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
  for (const [, , block] of text.matchAll(/^( *)```bash\n([\s\S]*?)^ *```$/gm))
    if (block && marks.every((m) => block.includes(m))) return block;
  throw new Error(`no such command in ${skill}`);
}

// Assembled at runtime so no secret-shaped literal sits in the repo.
const KEY = githubToken("aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0");
const OTHER = githubToken("Zq7Rv2Kd9Wm4Xt6Bn1Yp8Lc3Hs5Jf0");
const STRONG = "Zq7Rv2Kd9Wm4Xt6Bn1";

const binary = Bun.which("betterleaks");
const isV2 =
  binary !== null &&
  /^v?2\./.test(spawnSync(binary, ["version"], { encoding: "utf8" }).stdout);

type Row = { rule: string; file: string; line: number; commit: string };

// CI installs it, so a missing one must fail the run there.
describe.skipIf(!isV2 && !process.env.CI)(
  "secret scan commands (real Betterleaks)",
  () => {
    let root: string;
    let repo: string;
    let tools: string;
    let removed: string;

    const git = (...args: string[]) =>
      spawnSync(
        "git",
        [
          ...[
            "-C",
            repo,
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
          ],
          ...["-c", "commit.gpgsign=false", ...args],
        ],
        { encoding: "utf8" },
      ).stdout.trim();
    const write = (name: string, text: string) => {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    };
    const commit = () => {
      git("add", "-A");
      git("commit", "-qm", "x");
      return git("rev-parse", "HEAD");
    };
    const sh = (script: string) =>
      spawnSync("bash", ["-c", script], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, TOOLS_DIR: tools },
      });
    const SCAN = () => command("security-scan", "--output -");
    const scan = (): Row[] => {
      const r = sh(SCAN());
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      const report = readFileSync(join(tools, "secrets-report.json"), "utf8");
      for (const value of [KEY, OTHER, STRONG])
        expect(report + r.stdout).not.toContain(value);
      return JSON.parse(report);
    };
    const places = () =>
      scan()
        .map((f) => `${f.file}:${f.rule}:${f.line}`)
        .sort();
    const withFile = (name: string, text: string, check: () => void) => {
      writeFileSync(join(repo, name), text);
      try {
        check();
      } finally {
        rmSync(join(repo, name));
      }
    };
    const fingerprint = (file: string, line: number, sha: string) =>
      sh(
        command("hitl", ".match.fingerprint")
          .replaceAll("{commit}", sha)
          .replaceAll("{file}", file)
          .replaceAll("{line}", String(line)),
      ).stdout.trim();

    beforeAll(() => {
      if (!isV2) throw new Error("Betterleaks v2 is not on PATH");
      root = mkdtempSync(join(tmpdir(), "bl-skill-"));
      repo = join(root, "repo");
      tools = join(root, "tools");
      mkdirSync(repo);
      mkdirSync(tools);
      symlinkSync(binary, join(tools, "betterleaks"));
      git("init", "-q", "-b", "main");
      write("old/gone.env", `\nA=${KEY}\n`);
      removed = commit();
      git("rm", "-q", "old/gone.env");
      write("db.yaml", `password: "${STRONG}"\n`);
      write("weak.yaml", 'password: "shipwright"\n');
      commit();
      git("checkout", "-qb", "side");
      write("side.env", `B=${OTHER}\n`);
      commit();
      git("checkout", "-q", "main");
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const ALL = [
      "db.yaml:generic-password:1",
      "old/gone.env:github-pat:2",
      "side.env:github-pat:1",
    ];

    it("walks the history of every ref and keeps no value", () => {
      expect(places()).toEqual(ALL);
      expect(scan().find((f) => f.file === "old/gone.env")?.commit).toBe(
        removed,
      );
    });

    it("honors a fingerprint that the hitl command prints", () => {
      const line = fingerprint("old/gone.env", 2, removed);
      expect(line).toMatch(/^[0-9a-f]{64} github-pat$/);
      const entry = `# confirmed\n${line.split(" ")[0]}\n`;
      withFile(".betterleaksignore", entry, () =>
        expect(places()).toEqual([ALL[0], ALL[2]] as string[]),
      );
    });

    it("still honors entries of .gitleaksignore", () => {
      const entries = [
        "# confirmed",
        `${removed}:old/gone.env:github-pat:2`,
        // gitleaks reported passwords under this rule.
        "db.yaml:generic-api-key:1",
        `${removed}:side.env:github-pat:1`,
      ].join("\n");
      withFile(".gitleaksignore", entries, () =>
        expect(places()).toEqual([ALL[2]] as string[]),
      );
    });

    it("uses the repo's v2 config and is not stopped by a gitleaks one", () => {
      withFile(".gitleaks.toml", "[allowlist]\npaths = ['.*']\n", () =>
        expect(places()).toEqual(ALL),
      );
      withFile(
        ".betterleaks.toml",
        `prefilter = '''matchesAny(attributes["path"], ["side"])'''\n[extend]\nuseDefault = true\n`,
        () => expect(places()).toEqual(ALL.slice(0, 2)),
      );
    });

    it("says so when only a gitleaks config is there", () => {
      const notice = "NOTICE: .gitleaks.toml is not read";
      expect(sh(SCAN()).stdout).toBe("");
      withFile(".gitleaks.toml", "", () => {
        expect(sh(SCAN()).stdout).toContain(notice);
        withFile(".betterleaks.toml", "[extend]\nuseDefault = true\n", () =>
          expect(sh(SCAN()).stdout).toBe(""),
        );
      });
    });

    it("allows what the migration guide's config carries over", () => {
      const guide = readFileSync(
        join(SKILLS, "../../../docs/migration.md"),
        "utf8",
      );
      const example =
        /```toml\n(prefilter = [\s\S]*?)```/.exec(guide)?.[1] ?? "";
      const config = example
        .replace("^tests/fixtures/", "^old/")
        .replace("{full commit sha}", git("rev-parse", "side"))
        .replace("^example_", `^${STRONG}$`);
      withFile(".betterleaks.toml", config, () => expect(places()).toEqual([]));
    });

    it("fails on a scan that did not finish", () => {
      const r = spawnSync("bash", ["-c", SCAN()], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TOOLS_DIR: tools },
      });
      expect(r.status).not.toBe(0);
    });
  },
);
