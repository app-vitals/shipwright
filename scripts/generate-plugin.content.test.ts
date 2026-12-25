import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_MANIFEST_PATH,
  parseManifest,
} from "@app-vitals/agent-lib/plugin-gen";
import {
  assetProblems,
  checkAll,
  expectedAssets,
  isHandMaintained,
  orphanAssets,
  renderCodexAsset,
} from "./generate-plugin.ts";

const root = join(import.meta.dir, "..");
const manifest = parseManifest(
  readFileSync(join(root, DEFAULT_MANIFEST_PATH), "utf8"),
  DEFAULT_MANIFEST_PATH,
);

describe("plugin-src manifest", () => {
  test("parses and maps the agents tree for the claude target", () => {
    expect(manifest.mappings).toContainEqual({
      src: "plugin-src/shipwright/agents",
      out: "plugins/shipwright/agents",
      target: "claude",
    });
  });

  test("maps the plugin sources for the codex target", () => {
    expect(manifest.mappings).toContainEqual({
      src: "plugin-src/shipwright",
      out: "plugins/shipwright",
      target: "codex",
    });
  });

  test("every mapped src exists", () => {
    for (const m of manifest.mappings) {
      expect(existsSync(join(root, m.src))).toBe(true);
    }
  });

  test("every required-steps JSON cited by a generated skill exists", () => {
    const cite = /[\w./-]*references\/required-steps\/[\w-]+\.json/g;
    const missing: string[] = [];
    for (const skillsDir of [
      "plugins/shipwright/skills",
      "plugins/shipwright/codex/skills",
    ]) {
      for (const name of readdirSync(join(root, skillsDir))) {
        const rel = join(skillsDir, name, "SKILL.md");
        if (!existsSync(join(root, rel))) continue;
        for (const path of readFileSync(join(root, rel), "utf8").match(cite) ??
          []) {
          if (
            !path.startsWith("plugins/shipwright/references/required-steps/")
          ) {
            missing.push(`${rel}: non-repo-root path ${path}`);
          } else if (!existsSync(join(root, path))) {
            missing.push(`${rel}: ${path} does not exist`);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });

  test("generated output is current with no orphan markdown", () => {
    expect(checkAll()).toEqual([]);
  });

  test("non-markdown sources are copied verbatim to claude and rendered for codex", () => {
    const assets = expectedAssets();
    const src = readFileSync(
      join(root, "plugin-src/shipwright/references/principles.yml"),
      "utf8",
    );
    const cases: Array<[string, string]> = [
      ["plugins/shipwright/references/principles.yml", src],
      [
        "plugins/shipwright/codex/references/principles.yml",
        renderCodexAsset(src),
      ],
    ];
    for (const [path, content] of cases) {
      expect(assets.get(path)).toBe(content);
      expect(readFileSync(join(root, path), "utf8")).toBe(content);
    }
  });

  test("the codex principles.yml names AGENTS.md, not CLAUDE.md", () => {
    const codex = readFileSync(
      join(root, "plugins/shipwright/codex/references/principles.yml"),
      "utf8",
    );
    expect(codex).not.toContain("CLAUDE.md");
    expect(codex).toContain("AGENTS.md");
  });
});

describe("codex assets", () => {
  const withTree = (files: Record<string, string>, fn: (base: string) => void) => {
    const base = mkdtempSync(join(tmpdir(), "generate-plugin-"));
    try {
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(base, rel)), { recursive: true });
        writeFileSync(join(base, rel), content);
      }
      fn(base);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };

  test("a forbidden string the rewrites miss fails the check", () => {
    withTree(
      { "plugin-src/shipwright/references/demo.yml": "see .claude/settings\n" },
      (base) => {
        expect(assetProblems([".claude/"], base)).toEqual([
          'plugins/shipwright/codex/references/demo.yml contains Codex-forbidden string ".claude/"; add a rewrite to CODEX_ASSET_REWRITES in scripts/generate-plugin.ts or reword the source.',
        ]);
      },
    );
  });

  test("a rewritten forbidden string passes the check", () => {
    withTree(
      {
        "plugin-src/shipwright/references/demo.yml":
          "read CLAUDE.md or AGENTS.md\n",
      },
      (base) => {
        expect(assetProblems(["CLAUDE.md"], base)).toEqual([]);
        expect(
          expectedAssets(base).get("plugins/shipwright/codex/references/demo.yml"),
        ).toBe("read AGENTS.md\n");
      },
    );
  });

  test("a codex asset with no source is an orphan", () => {
    withTree(
      {
        "plugin-src/shipwright/references/kept.yml": "a: 1\n",
        "plugins/shipwright/codex/references/kept.yml": "a: 1\n",
        "plugins/shipwright/codex/references/stale.yml": "b: 2\n",
        "plugins/shipwright/codex/skills/demo/agents/openai.yaml": "x: 1\n",
        "plugins/shipwright/codex/skills/demo/SKILL.md": "# demo\n",
        "plugins/shipwright/references/hand.json": "{}\n",
      },
      (base) => {
        expect(orphanAssets(base)).toEqual([
          "plugins/shipwright/codex/references/stale.yml",
        ]);
        expect(assetProblems([], base)).toEqual([
          "plugins/shipwright/codex/references/stale.yml has no source under plugin-src/shipwright; run `bun run generate:plugin`.",
        ]);
      },
    );
  });
});

describe("isHandMaintained", () => {
  test("treats markdown in mapped output trees as generated", () => {
    for (const path of [
      "plugins/shipwright/codex/references/x.md",
      "plugins/shipwright/codex/skills/x/SKILL.md",
      "plugins/shipwright/skills/x/SKILL.md",
      "plugins/shipwright/agents/x.md",
      "plugins/shipwright/references/x.md",
    ]) {
      expect(isHandMaintained(path)).toBe(false);
    }
  });

  test("treats markdown outside the mapped trees as hand-maintained", () => {
    expect(isHandMaintained("plugins/shipwright/README.md")).toBe(true);
    expect(isHandMaintained("plugins/shipwright/CLAUDE.md")).toBe(true);
  });
});

describe("fragments", () => {
  const names = (target: string): string[] =>
    readdirSync(join(root, "plugin-src/fragments", target)).sort();

  test("every fragment has both a claude and a codex version", () => {
    expect(names("codex")).toEqual(names("claude"));
  });

  test("codex fragments carry no Claude-only wording", () => {
    for (const name of names("codex")) {
      const text = readFileSync(
        join(root, "plugin-src/fragments/codex", name),
        "utf8",
      );
      expect(text).not.toMatch(/Claude|CLAUDE|\.claude|claude -p/);
    }
  });
});

describe("codex renderings name real Codex paths and behavior", () => {
  const read = (rel: string): string =>
    readFileSync(join(root, "plugins/shipwright", rel), "utf8");
  const codexMarkdown = (): Array<[string, string]> => {
    const out: Array<[string, string]> = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
        const child = join(rel, e.name);
        if (e.isDirectory()) walk(child);
        else if (e.name.endsWith(".md")) {
          out.push([child, readFileSync(join(root, child), "utf8")]);
        }
      }
    };
    walk("plugins/shipwright/codex");
    return out;
  };

  test("no codex file cites a Claude-layout path that does not exist on Codex", () => {
    const bad =
      /\.codex\/(settings(\.local)?\.json|commands\/|plugins\/known_marketplaces\.json)|\.codex\/projects|plugins\/shipwright\/AGENTS\.md|\.\/AGENTS\.override\.md|headless \(`-p`\)/;
    const hits = codexMarkdown()
      .filter(([, text]) => bad.test(text))
      .map(([path]) => path);
    expect(hits).toEqual([]);
  });

  test("leak-scan passes each target's transcript directory to patrol.ts", () => {
    expect(read("codex/skills/leak-scan/SKILL.md")).toContain(
      '--projects "$HOME/.codex/sessions"',
    );
    // Claude keeps patrol.ts's own default, so its command is unchanged.
    expect(read("skills/leak-scan/SKILL.md")).not.toContain("--projects");
  });

  test("claude renderings keep their pre-port wording", () => {
    const cases: Array<[string, string]> = [
      ["skills/leak-scan/SKILL.md", '--cron "$CRON_ID" ${DRY_RUN:+--dry-run}'],
      [
        "agents/learning-dreamer.md",
        "~/.claude/projects/<sanitized-path>/*.jsonl",
      ],
      [
        "skills/learning-capture/SKILL.md",
        "section in the current project's `CLAUDE.local.md`. Do the",
      ],
      [
        "skills/plan-session/SKILL.md",
        "change to .claude/commands/docs-sync.md directly",
      ],
      [
        "skills/prd/SKILL.md",
        "see `plugins/shipwright/CLAUDE.md`'s Design Constitution), so",
      ],
      [
        "skills/unblock/SKILL.md",
        "which the CLI blocks unconditionally — blocked on",
      ],
      [
        "references/methodology-contracts/prd.md",
        '(`plugins/shipwright/CLAUDE.md`, "Candidate Selection Contract" section)',
      ],
      [
        "references/patch/guards-escalation.md",
        "which the Claude Code\n  CLI blocks unconditionally in automated runs",
      ],
    ];
    for (const [rel, snippet] of cases) {
      expect(read(rel)).toContain(snippet);
    }
  });

  test("codex review passes a gpt- entry model through instead of the Claude tier fallback", () => {
    const step7 = read("codex/references/review/step7-dispatch.md");
    expect(step7).toContain(
      "A Codex slug such as `gpt-5.5` is passed through as the model.",
    );
    expect(step7).not.toContain("never pass it to the Agent tool");
    expect(read("codex/references/review/multi-reviewer.md")).toContain(
      "(the entry's model, else",
    );
  });

  test("dream skills read Codex rollouts from the sessions tree", () => {
    for (const rel of [
      "codex/skills/learn-dream/SKILL.md",
      "codex/skills/learning-dreamer/SKILL.md",
    ]) {
      expect(read(rel)).toContain(
        "~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl",
      );
    }
  });

  test("the personal context file does not shadow the committed AGENTS.md", () => {
    const text = read("codex/skills/learning-capture/SKILL.md");
    expect(text).toContain("| **Project · personal** | `~/.codex/AGENTS.md`");
    expect(read("codex/skills/learn/SKILL.md")).toContain(
      "`~/.codex/AGENTS.md` for personal",
    );
  });

  test("the .codex/** guard cites the Codex sandbox, not a headless flag", () => {
    expect(read("codex/references/patch/guards-escalation.md")).toContain(
      "The Codex sandbox keeps the workspace's `.codex/**` read-only",
    );
  });
});
