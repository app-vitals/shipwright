/**
 * Unit tests for pattern-gate-detect.ts — pure logic over fixture file trees.
 */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell and workflow variables under test
import { describe, expect, test } from "bun:test";
import { ciRunsPatternCheck } from "./pattern-gate-detect.ts";

type Tree = Record<string, string>;

const WF = ".github/workflows/ci.yml";

const runs = (tree: Tree): boolean =>
  ciRunsPatternCheck(
    Object.keys(tree),
    Object.keys(tree).filter((f) =>
      /^(\.github\/workflows\/|\.gitlab-ci\.yml|\.circleci\/|Jenkinsfile)/.test(
        f,
      ),
    ),
    (p) => tree[p],
  );

const steps = (...run: string[]): string =>
  `jobs:\n  ci:\n    steps:\n${run.map((r) => `      - run: ${r}\n`).join("")}`;

const block = (...lines: string[]): string =>
  `jobs:\n  ci:\n    steps:\n      - name: gate\n        run: |\n${lines.map((l) => `          ${l}\n`).join("")}`;

const WRAPPER =
  'import { check } from "../plugins/shipwright/scripts/pattern-check.ts";\ncheck();\n';

const pkg = (scripts: Record<string, string>): string =>
  JSON.stringify({ name: "widgets", scripts });

describe("pattern-check run by CI", () => {
  const cases: Record<string, Tree> = {
    "the script run directly": {
      [WF]: steps("bun plugins/shipwright/scripts/pattern-check.ts --repo ."),
    },
    "the script from the installed plugin root": {
      [WF]: block(
        "set -e",
        'bun "${CLAUDE_PLUGIN_ROOT}/scripts/pattern-check.ts" --repo . \\',
        '  --defaults "${CLAUDE_PLUGIN_ROOT}/references/patterns"',
      ),
    },
    "the script from a plugin cache path": {
      [WF]: steps(
        "bun ~/.claude/plugins/cache/shipwright/shipwright/scripts/pattern-check.ts",
      ),
    },
    "a path behind a workflow expression": {
      [WF]: steps(
        "bun ${{ github.workspace }}/tools/shipwright/scripts/pattern-check.ts",
      ),
    },
    "a wrapper script that imports it": {
      [WF]: steps("bun scripts/pattern-check-ci.ts --repo ."),
      "scripts/pattern-check-ci.ts": WRAPPER,
    },
    "a wrapper script of another name that spawns it": {
      [WF]: steps("node tools/gate.mjs"),
      "tools/gate.mjs": 'spawnSync("bun", ["vendor/sw/pattern-check.ts"]);\n',
    },
    "a shell wrapper": {
      [WF]: steps("./scripts/gate.sh"),
      "scripts/gate.sh":
        '#!/bin/sh\nexec bun "$PLUGIN/scripts/pattern-check.ts" --repo .\n',
    },
    "a package script": {
      [WF]: steps("bun run gate"),
      "package.json": pkg({ gate: "bun scripts/pattern-check-ci.ts" }),
      "scripts/pattern-check-ci.ts": WRAPPER,
    },
    "a package script through npm after a cd": {
      [WF]: steps("cd tools && npm run gate"),
      "tools/package.json": pkg({ gate: "tsx pattern-check.ts" }),
    },
    "an npm test script, behind mise": {
      [WF]: steps("mise exec -- npm test"),
      "package.json": pkg({ test: "bun test && bun pattern-check.ts" }),
    },
    "a yarn shorthand": {
      [WF]: steps("yarn gate"),
      "package.json": pkg({ gate: "bun pattern-check.ts" }),
    },
    "a go-task task, through a sub-task": {
      [WF]: steps("task gate"),
      "Taskfile.yml":
        "tasks:\n  gate:\n    cmds:\n      - task: patterns\n  patterns:\n    cmds:\n      - bun {{ .ROOT }}/scripts/pattern-check.ts\n",
    },
    "a make prerequisite": {
      [WF]: steps("make ci"),
      Makefile:
        "ci: patterns\n\t@echo done\n\npatterns:\n\t@bun scripts/pattern-check.ts\n",
    },
    "a GitLab script list": {
      ".gitlab-ci.yml":
        "gate:\n  script:\n    - bun scripts/pattern-check.ts\n",
    },
    "a CircleCI command": {
      ".circleci/config.yml":
        "jobs:\n  a:\n    steps:\n      - run:\n          name: gate\n          command: bun scripts/pattern-check.ts\n",
    },
    "a Jenkins sh step": {
      Jenkinsfile: "node {\n  sh 'bun scripts/pattern-check.ts'\n}\n",
    },
  };
  for (const [name, tree] of Object.entries(cases)) {
    test(`counts ${name}`, () => expect(runs(tree)).toBe(true));
  }
});

describe("pattern-check not run by CI", () => {
  const cases: Record<string, Tree> = {
    "no CI at all": { "scripts/pattern-check.ts": "export {};\n" },
    "a commented-out step": {
      [WF]: `${steps("bun test")}      # - run: bun scripts/pattern-check.ts\n`,
    },
    "a commented-out line in a run block": {
      [WF]: block("# bun scripts/pattern-check.ts", "bun test"),
    },
    "a trailing shell comment": {
      [WF]: block("bun test # then bun scripts/pattern-check.ts"),
    },
    "a path filter only": {
      [WF]: `on:\n  push:\n    paths:\n      - scripts/pattern-check.ts\n${steps("bun test")}`,
    },
    "a step named after it": {
      [WF]: "jobs:\n  pattern-check:\n    steps:\n      - name: pattern-check\n        run: bun test\n",
    },
    "linting the script": {
      [WF]: steps("bunx biome lint scripts/pattern-check.ts"),
    },
    "testing the script": {
      [WF]: steps("bun test scripts/pattern-check.integration.test.ts"),
      "scripts/pattern-check.integration.test.ts": WRAPPER,
    },
    "an echo that mentions it": {
      [WF]: steps('echo "skipped && bun scripts/pattern-check.ts"'),
    },
    "a wrapper that only mentions it in a comment": {
      [WF]: steps("bun scripts/gate.ts"),
      "scripts/gate.ts": '// see "pattern-check.ts"\nconsole.log(1);\n',
    },
    "a script that only imports its types": {
      [WF]: steps("bun scripts/report.ts"),
      "scripts/report.ts":
        'import type { Out } from "./pattern-check.ts";\nconsole.log(1);\n',
    },
    "a package script CI never calls": {
      [WF]: steps("bun run lint"),
      "package.json": pkg({
        lint: "biome lint .",
        gate: "bun pattern-check.ts",
      }),
    },
    "npm ci, which runs no script named ci": {
      [WF]: steps("npm ci"),
      "package.json": pkg({ ci: "bun pattern-check.ts" }),
    },
    "a make target CI never calls": {
      [WF]: steps("make test"),
      Makefile: "test:\n\tbun test\n\ngate:\n\tbun pattern-check.ts\n",
    },
    "a self-referencing task": {
      [WF]: steps("task gate"),
      "Taskfile.yml": "tasks:\n  gate:\n    cmds:\n      - task: gate\n",
    },
    "a commented-out Jenkins step": {
      Jenkinsfile: "node {\n  // sh 'bun scripts/pattern-check.ts'\n}\n",
    },
    "an unparseable workflow": { [WF]: "jobs: [\n" },
  };
  for (const [name, tree] of Object.entries(cases)) {
    test(`ignores ${name}`, () => expect(runs(tree)).toBe(false));
  }
});
