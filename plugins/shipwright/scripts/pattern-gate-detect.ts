/**
 * plugins/shipwright/scripts/pattern-gate-detect.ts
 *
 * Does CI run pattern-check? Reads the commands CI actually executes (never
 * comments, step names or path filters) and follows what they call: a wrapper
 * script in the repo, a package script, a go-task task or a make/just target.
 * The plugin's own `pattern-check.ts` counts from any path, so a repo running
 * it from the installed plugin passes.
 *
 * Pure: reads only through the injected `read`.
 */
import * as yaml from "js-yaml";
import { isJsLike, stripComments } from "./pattern-detectors.ts";

interface Repo {
  files: readonly string[];
  read(path: string): string | undefined;
  /** Scripts and targets already followed, so cycles end. */
  seen: Set<string>;
}

const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

const isMapping = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseYaml(text: string): unknown {
  try {
    return yaml.load(text);
  } catch {
    return undefined;
  }
}

/** Keys whose string values a CI system runs as shell commands. */
const COMMAND_KEYS = new Set([
  "run",
  "script",
  "before_script",
  "after_script",
  "bash",
  "command",
  "commands",
]);

function yamlCommands(node: unknown, isCommand: boolean): string[] {
  if (typeof node === "string") return isCommand ? [node] : [];
  if (Array.isArray(node))
    return node.flatMap((n) => yamlCommands(n, isCommand));
  if (!isMapping(node)) return [];
  return Object.entries(node).flatMap(([k, v]) =>
    yamlCommands(v, COMMAND_KEYS.has(k)),
  );
}

const JENKINS_SH =
  /\bsh\b\s*\(?\s*(?:script\s*:\s*)?(?:'''([\s\S]*?)'''|"""([\s\S]*?)"""|'([^'\n]*)'|"([^"\n]*)")/g;

function ciCommands(path: string, content: string): string[] {
  if (base(path) !== "Jenkinsfile")
    return yamlCommands(parseYaml(content), false);
  return [...stripComments(content).matchAll(JENKINS_SH)].map(
    (m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? "",
  );
}

/** Split shell text into commands (word lists), dropping comments. */
function shellCommands(text: string): string[][] {
  const src = text
    .replace(/\\\r?\n/g, " ")
    .replace(/\$?\{\{[^}\n]*\}\}/g, "$EXPR");
  const out: string[][] = [];
  let words: string[] = [];
  let word = "";
  const endWord = () => {
    if (word) words.push(word);
    word = "";
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i] as string;
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      const stop = end === -1 ? src.length : end;
      word += src.slice(i + 1, stop);
      i = stop;
    } else if (c === "#" && word === "") {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (";&|\n()".includes(c)) endCommand();
    else if (/\s/.test(c)) endWord();
    else word += c;
  }
  endCommand();
  return out;
}

/** Words that precede the real command. */
const PREFIX =
  /^([A-Za-z_]\w*=.*|sudo|time|env|exec|command|nohup|if|then|else|do|!|--|mise|x)$/;
const SCRIPT_EXT = /\.(ts|tsx|js|mjs|cjs|mts|cts|sh|bash)$/;
const BUN_SUBCOMMANDS = new Set(["add", "build", "i", "install", "test", "x"]);

const runsAny = (repo: Repo, text: string): boolean =>
  shellCommands(text).some((words) => runsCommand(repo, words));

/** True when this one command leads to pattern-check. */
function runsCommand(repo: Repo, words: string[]): boolean {
  let start = 0;
  while (start < words.length && PREFIX.test(words[start] as string)) start++;
  const [head, ...args] = words.slice(start);
  if (!head) return false;
  const tool = base(head);
  const plain = args.filter((a) => !a.startsWith("-"));
  const afterRun = plain.includes("run")
    ? plain.slice(plain.indexOf("run") + 1)
    : undefined;
  switch (tool) {
    case "bun":
    case "node":
    case "deno":
    case "tsx":
    case "ts-node": {
      const rest = afterRun ?? plain;
      if (!afterRun && BUN_SUBCOMMANDS.has(rest[0] ?? "")) return false;
      const script = rest.find((a) => SCRIPT_EXT.test(a));
      if (script) return runsScript(repo, script);
      return tool === "bun" && runsPackageScript(repo, rest[0]);
    }
    case "bash":
    case "sh":
    case "zsh": {
      const inline = args.indexOf("-c");
      if (inline >= 0) return runsAny(repo, args[inline + 1] ?? "");
      return plain[0] !== undefined && runsScript(repo, plain[0]);
    }
    case "npm":
      // Only `npm test` runs a script without `run`.
      return runsPackageScript(
        repo,
        afterRun?.[0] ?? (plain[0] === "test" ? "test" : undefined),
      );
    case "pnpm":
    case "yarn":
      return runsPackageScript(repo, (afterRun ?? plain)[0]);
    case "task":
    case "go-task":
      return plain.some((t) => runsTask(repo, t));
    case "make":
    case "just":
      return plain.some((t) => runsTarget(repo, tool, t));
    default:
      return (
        (head.includes("/") || SCRIPT_EXT.test(head)) && runsScript(repo, head)
      );
  }
}

/** An import or a path string naming pattern-check, outside comments. */
const PATTERN_CHECK_REF =
  /(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'][^"'\n]*\bpattern-check(\.[cm]?[jt]s)?["']|["'`][^"'`\n]*\bpattern-check\.[cm]?[jt]s["'`]/;
const TYPE_IMPORT = /\bimport\s+type\b[^;'"]*["'][^"'\n]*["']/g;

/** True when running the script at `path` runs pattern-check. */
function runsScript(repo: Repo, path: string): boolean {
  // Drop a leading directory variable ($GITHUB_WORKSPACE/, ${ROOT}/) and ./
  const rel = path.replace(/^\$\{?\w+\}?\//, "").replace(/^(\.\/)+/, "");
  if (/^pattern-check\.[cm]?[jt]s$/.test(base(rel))) return true;
  if (/[._](test|spec)\./.test(base(rel))) return false;
  // A suffix match covers a `cd` or working-directory before the command.
  return repo.files
    .filter((f) => f === rel || f.endsWith(`/${rel}`))
    .some((f) => {
      if (repo.seen.has(`script:${f}`)) return false;
      repo.seen.add(`script:${f}`);
      const content = repo.read(f) ?? "";
      if (!isJsLike(f)) return runsAny(repo, content);
      return PATTERN_CHECK_REF.test(
        stripComments(content).replace(TYPE_IMPORT, ""),
      );
    });
}

/** Run `visit` once per name over every repo file whose name matches. */
function follow(
  repo: Repo,
  key: string,
  fileName: RegExp,
  visit: (content: string) => boolean,
): boolean {
  if (repo.seen.has(key)) return false;
  repo.seen.add(key);
  return repo.files
    .filter((f) => fileName.test(base(f)))
    .some((f) => visit(repo.read(f) ?? ""));
}

function runsPackageScript(repo: Repo, name: string | undefined): boolean {
  if (!name) return false;
  return follow(repo, `package:${name}`, /^package\.json$/, (content) => {
    const pkg = parseYaml(content); // JSON is YAML
    const scripts = isMapping(pkg) ? pkg.scripts : undefined;
    const script = isMapping(scripts) ? scripts[name] : undefined;
    return typeof script === "string" && runsAny(repo, script);
  });
}

function runsTask(repo: Repo, name: string): boolean {
  const fileName = /^[Tt]askfile(\.dist)?\.ya?ml$/;
  return follow(repo, `task:${name}`, fileName, (content) => {
    const doc = parseYaml(content);
    const tasks = isMapping(doc) ? doc.tasks : undefined;
    const task = isMapping(tasks) ? tasks[name] : undefined;
    const steps = isMapping(task)
      ? [task.cmd, task.cmds, task.deps].flat()
      : [task].flat();
    return steps.some((step) => {
      if (typeof step === "string") return runsAny(repo, step);
      if (!isMapping(step)) return false;
      if (typeof step.task === "string") return runsTask(repo, step.task);
      return typeof step.cmd === "string" && runsAny(repo, step.cmd);
    });
  });
}

function runsTarget(repo: Repo, tool: "make" | "just", name: string): boolean {
  if (!/^[\w.-]+$/.test(name)) return false;
  const fileName =
    tool === "make" ? /^(GNUmakefile|[Mm]akefile)$/ : /^\.?[Jj]ustfile$/;
  const rule = new RegExp(
    `^@?${name.replaceAll(".", "\\.")}(?:[ \\t][^:\\n]*)?:(?!=)(.*)$((?:\\n(?:[ \\t].*)?)*)`,
    "m",
  );
  return follow(repo, `${tool}:${name}`, fileName, (content) => {
    const m = rule.exec(content);
    if (!m) return false;
    const [, deps = "", recipe = ""] = m;
    return (
      deps.split(/\s+/).some((d) => d && runsTarget(repo, tool, d)) ||
      runsAny(repo, recipe.replace(/^[ \t]+[@+-]+/gm, ""))
    );
  });
}

/** True when a command in one of `ciFiles` leads to pattern-check. */
export function ciRunsPatternCheck(
  files: readonly string[],
  ciFiles: readonly string[],
  read: (path: string) => string | undefined,
): boolean {
  return ciFiles.some((f) =>
    ciCommands(f, read(f) ?? "").some((text) =>
      runsAny({ files, read, seen: new Set() }, text),
    ),
  );
}
