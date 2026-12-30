/**
 * plugins/shipwright/scripts/review-base-config.ts
 *
 * The rules and security facts a review judges a PR by, resolved from the base
 * branch. A PR must not be able to hide its own problem by declaring a public
 * route or a sweep test, or by disabling a principle, so nothing here reads the
 * PR head. Pure: the caller supplies a reader for the base branch.
 */

import * as yaml from "js-yaml";
import {
  CONFIG_DIR,
  LEGACY_DIR,
  loadPrinciplesWith,
  PrinciplesError,
  readDefaultPrinciples,
} from "./principles.ts";
import {
  CONTRACT_PATH,
  loadSecurityContractWith,
} from "./security-contract.ts";

const SECURITY_MD_PATHS = ["SECURITY.md", ".github/SECURITY.md"];

export interface BaseConfig {
  /** YAML: the effective principles, all domains. */
  principles: string;
  /** Markdown: the security contract and SECURITY.md. */
  securityContext: string;
}

export interface BaseConfigSource {
  /** Shown in the output, e.g. `origin/main`. */
  baseRef: string;
  changedFiles: string[];
  /** Path of the plugin's default principles file. */
  principlesDefault: string;
  /** Repo-relative deprecated config directory. */
  legacyDir?: string;
  /** Reads a repo-relative file at the base branch; null when absent. */
  readBase: (relPath: string) => string | null;
}

/** Every repo file `buildBaseConfig` may ask its reader for. */
export function baseConfigFiles(legacyDir: string = LEGACY_DIR): string[] {
  return [
    `${CONFIG_DIR}/principles.yml`,
    `${legacyDir}/principles.md`,
    CONTRACT_PATH,
    ...SECURITY_MD_PATHS,
  ];
}

function basePrinciples(src: BaseConfigSource): string {
  const dump = (doc: Record<string, unknown>) =>
    `# Principles for this review, resolved from ${src.baseRef}, not the PR head.\n${yaml.dump(doc, { lineWidth: 100 })}`;
  try {
    const { source, notices, principles, disabled } = loadPrinciplesWith(
      src.readBase,
      { defaultPath: src.principlesDefault, legacyDir: src.legacyDir },
    );
    return dump({ source, notices, disabled, principles });
  } catch (e) {
    if (!(e instanceof PrinciplesError)) throw e;
    return dump({
      source: "default",
      notices: [
        `The override on ${src.baseRef} is invalid and was ignored: ${e.errors.join("; ")}`,
      ],
      disabled: [],
      principles: readDefaultPrinciples(src.principlesDefault),
    });
  }
}

function changedNote(src: BaseConfigSource, path: string): string {
  return src.changedFiles.includes(path)
    ? `\nThis PR changes \`${path}\`. The PR's version is not a fact for this review.\n`
    : "";
}

function contractSection(src: BaseConfigSource): string {
  const { status, errors } = loadSecurityContractWith(src.readBase);
  if (status === "none")
    return `No \`${CONTRACT_PATH}\` on ${src.baseRef}: no route is declared public and no sweep test is declared.\n`;
  if (status === "invalid")
    return `The file on ${src.baseRef} is invalid, so it counts as no contract: ${errors.join("; ")}\n`;
  return `\`\`\`yaml\n${(src.readBase(CONTRACT_PATH) ?? "").trimEnd()}\n\`\`\`\n`;
}

function securityMdSection(src: BaseConfigSource): string {
  for (const path of SECURITY_MD_PATHS) {
    const text = src.readBase(path);
    if (text !== null) return `${text.trimEnd()}\n`;
  }
  return `No \`SECURITY.md\` on ${src.baseRef}.\n`;
}

/**
 * Build both files' contents. An invalid base config never fails the review; a
 * missing or empty plugin default does, because the reviewer would otherwise get
 * a principles file with no questions in it.
 */
export function buildBaseConfig(src: BaseConfigSource): BaseConfig {
  if (readDefaultPrinciples(src.principlesDefault).length === 0)
    throw new Error(
      `principlesDefault "${src.principlesDefault}" is missing or has no principles; pass the path of the plugin's references/principles.yml`,
    );
  return {
    principles: basePrinciples(src),
    securityContext: [
      `# Security facts for this review, from ${src.baseRef}, not the PR head\n`,
      `# ${CONTRACT_PATH}\n${changedNote(src, CONTRACT_PATH)}`,
      contractSection(src),
      `# SECURITY.md\n${SECURITY_MD_PATHS.map((p) => changedNote(src, p)).join("")}`,
      securityMdSection(src),
    ].join("\n"),
  };
}
