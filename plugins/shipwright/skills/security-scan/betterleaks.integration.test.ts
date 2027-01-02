import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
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

// Runs the commands as the skills and docs give them, against a throwaway repo.
const SKILLS = join(import.meta.dir, "..");
const ROOT = join(SKILLS, "../../..");
/** The first bash block of a markdown file that holds every one of `marks`. */
function commandIn(path: string, ...marks: string[]): string {
  const text = readFileSync(path, "utf8");
  for (const [, , block] of text.matchAll(/^( *)```bash\n([\s\S]*?)^ *```$/gm))
    if (block && marks.every((m) => block.includes(m))) return block;
  throw new Error(`no such command in ${path}`);
}
const command = (skill: string, ...marks: string[]) =>
  commandIn(join(SKILLS, skill, "SKILL.md"), ...marks);

// Assembled at runtime so no secret-shaped literal sits in the repo.
const KEY = githubToken("aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0");
const OTHER = githubToken("Zq7Rv2Kd9Wm4Xt6Bn1Yp8Lc3Hs5Jf0");
const STRONG = "Zq7Rv2Kd9Wm4Xt6Bn1";

const binary = Bun.which("betterleaks");
const isV2 =
  binary !== null &&
  /^v?2\./.test(spawnSync(binary, ["version"], { encoding: "utf8" }).stdout);

const triage = () =>
  command("system-cron-triage", "betterleaks fs").replaceAll(
    "{rule}",
    "github-pat",
  );
const leakDoc = () =>
  commandIn(join(ROOT, "docs/leak-patrol.md"), "betterleaks fs").replaceAll(
    "RULE",
    "github-pat",
  );
const hitl = (commit: string, file: string, line: number) =>
  command("hitl", ".match.fingerprint")
    .replaceAll("{commit}", commit)
    .replaceAll("{file}", file)
    .replaceAll("{line}", String(line));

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
    const sh = (script: string, env: Record<string, string> = {}) =>
      spawnSync("bash", ["-c", script], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, TOOLS_DIR: tools, ...env },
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
      sh(hitl(sha, file, line)).stdout.trim();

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
      const guide = readFileSync(join(ROOT, "docs/migration.md"), "utf8");
      const example =
        /```toml\n(prefilter = [\s\S]*?)```/.exec(guide)?.[1] ?? "";
      const config = example
        .replace("^tests/fixtures/", "^old/")
        .replace("{full commit sha}", git("rev-parse", "side"))
        .replace("^example_", `^${STRONG}$`);
      withFile(".betterleaks.toml", config, () => expect(places()).toEqual([]));
    });

    it("allows in this repo only what .gitleaks.toml allows", () => {
      const { allowlist } = Bun.TOML.parse(
        readFileSync(join(ROOT, ".gitleaks.toml"), "utf8"),
      ) as { allowlist: { paths: string[]; regexes: string[] } };
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 1024,
        publicKeyEncoding: { type: "pkcs1", format: "pem" },
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
      });
      const main = git("rev-parse", "HEAD");
      git("checkout", "-q", "--orphan", "fixtures");
      git("rm", "-rqf", ".");
      for (const path of allowlist.paths)
        write(path.replaceAll("\\", ""), `A=${KEY}\n`);
      write("admin/src/template.txt", privateKey.replaceAll("\n", "&#10;"));
      write("admin/src/real.pem", privateKey);
      write("admin/src/push.unit.test.ts", `A=${OTHER}\n`);
      commit();
      const added = () => places().filter((p) => p.startsWith("admin/"));
      try {
        expect(allowlist.regexes).toHaveLength(1);
        expect(added()).toHaveLength(allowlist.paths.length + 3);
        copyFileSync(
          join(ROOT, ".betterleaks.toml"),
          join(repo, ".betterleaks.toml"),
        );
        expect(added()).toEqual([
          "admin/src/push.unit.test.ts:github-pat:1",
          "admin/src/real.pem:private-key:1",
        ]);
      } finally {
        rmSync(join(repo, ".betterleaks.toml"), { force: true });
        git("checkout", "-qf", "main");
        git("branch", "-qD", "fixtures");
      }
      expect(git("rev-parse", "HEAD")).toBe(main);
    });

    it("lists the places of a rule in the transcripts without the value", () => {
      const dir = join(root, "home/.claude/projects/p");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "a.jsonl"), `{}\n{"text":"${KEY}"}\n`);
      writeFileSync(join(dir, "b.jsonl"), `{"password":"${STRONG}"}\n`);
      const r = sh(triage(), { HOME: join(root, "home") });
      expect(r.stderr).not.toContain(KEY);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(`${join(dir, "a.jsonl")}:2\n`);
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

// A stub scanner, so these run without the real one.
describe("secret scan commands on an unfinished scan", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bl-stub-"));
    writeFileSync(
      join(dir, "betterleaks"),
      '#!/bin/sh\nif [ "$1" = version ]; then echo 2.0.3; exit; fi\nprintf %s "$REPORT"\nexit "$STATUS"\n',
      { mode: 0o755 },
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const report = (version: string, state: string) =>
    JSON.stringify({
      schema_version: version,
      scan: { state },
      findings: [
        {
          rule_id: "github-pat",
          location: { path: "a.env", start_line: 2 },
          match: { entropy: 5, fingerprint: "f00d" },
          attributes: { "git.sha": "c1" },
        },
      ],
    });
  const COMPLETE = report("1", "complete");
  const run = (script: string, REPORT: string, STATUS = "0") =>
    spawnSync("bash", ["-c", script], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        HOME: dir,
        TOOLS_DIR: dir,
        REPORT,
        STATUS,
      },
    });

  const COMMANDS: [string, () => string, string][] = [
    ["security-scan", () => command("security-scan", "--output -"), ""],
    ["system-cron-triage", triage, "a.env:2\n"],
    ["docs/leak-patrol.md", leakDoc, "a.env:2\n"],
    ["hitl", () => hitl("c1", "a.env", 2), "f00d github-pat\n"],
  ];

  describe.each(COMMANDS)("%s", (_skill, script, printed) => {
    it("passes on a complete report", () => {
      const r = run(script(), COMPLETE);
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toBe(printed);
    });

    it.each([
      ["an incomplete scan", report("1", "incomplete"), "0"],
      ["another schema", report("2", "complete"), "0"],
      ["no report", "", "0"],
      ["a failed scanner", COMPLETE, "1"],
    ])("fails on %s", (_case, text, status) => {
      expect(run(script(), text, status).status).not.toBe(0);
    });
  });
});
