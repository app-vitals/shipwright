#!/usr/bin/env bun
/**
 * validate-proposed-pattern.ts — check a duplication-scan `proposed_pattern`
 * against the pattern schema (patterns.ts loader). Never writes to the repo:
 * the proposal is materialized in a throwaway temp repo and loaded there.
 *
 * CLI: bun validate-proposed-pattern.ts <proposal.json> [--defaults <dir>]
 * Prints `{ valid, errors }`; exit 0 when valid, 1 when invalid, 2 on usage error.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DETECTOR_TYPES,
  excludeGlobs,
  runDetector,
} from "./pattern-detectors.ts";
import {
  runSecurityDetector,
  SECURITY_DETECTOR_TYPES,
} from "./pattern-security-detectors.ts";
import {
  runStructuralDetector,
  STRUCTURAL_DETECTOR_TYPES,
} from "./pattern-structural-detectors.ts";
import { loadPatterns, PATTERNS_DIR, PatternError } from "./patterns.ts";

export interface ProposalResult {
  valid: boolean;
  errors: string[];
}

/** Validate one proposed pattern (a plain object) with the real loader. */
export function validateProposedPattern(
  proposal: unknown,
  defaultsDir?: string,
): ProposalResult {
  if (
    typeof proposal !== "object" ||
    proposal === null ||
    Array.isArray(proposal)
  )
    return { valid: false, errors: ["proposed_pattern: must be a mapping"] };
  const root = mkdtempSync(join(tmpdir(), "proposed-pattern-"));
  try {
    mkdirSync(join(root, PATTERNS_DIR), { recursive: true });
    // JSON is a YAML subset, so the loader reads it as a normal pattern file.
    writeFileSync(
      join(root, PATTERNS_DIR, "proposed.yml"),
      JSON.stringify(proposal),
    );
    const { patterns } = loadPatterns({ repoRoot: root, defaultsDir });
    // The loader only checks detector.type is non-blank; dry-run each detector
    // on an empty file list so config errors surface here, not at pattern-check.
    const errors: string[] = [];
    for (const p of patterns) {
      try {
        const type = p.detector.type;
        excludeGlobs(p);
        if ((DETECTOR_TYPES as readonly string[]).includes(type))
          runDetector(p, []);
        else if (
          (STRUCTURAL_DETECTOR_TYPES as readonly string[]).includes(type)
        )
          runStructuralDetector(p, []);
        else if ((SECURITY_DETECTOR_TYPES as readonly string[]).includes(type))
          runSecurityDetector(p, []);
        else throw new Error(`unknown detector type ${type}`);
      } catch (e) {
        errors.push(`${p.id}: detector: ${(e as Error).message}`);
      }
    }
    return errors.length
      ? { valid: false, errors }
      : { valid: true, errors: [] };
  } catch (e) {
    if (e instanceof PatternError) return { valid: false, errors: e.errors };
    throw e;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const di = args.indexOf("--defaults");
  const defaults = di >= 0 ? args[di + 1] : undefined;
  const file = args.find(
    (a, i) => !a.startsWith("--") && (di < 0 || i !== di + 1),
  );
  if (!file) {
    console.error(
      "usage: validate-proposed-pattern.ts <proposal.json> [--defaults <dir>]",
    );
    process.exit(2);
  }
  const result = validateProposedPattern(
    JSON.parse(readFileSync(file, "utf8")),
    defaults,
  );
  console.log(JSON.stringify(result));
  process.exit(result.valid ? 0 : 1);
}
