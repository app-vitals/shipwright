/**
 * plugins/shipwright/scripts/reliability/config.ts
 *
 * Reads `.shipwright/reliability.yml`: the watched-service name patterns and
 * optional thresholds. Which provider is used is not configured (collect.ts).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { loadSchema, validateText } from "../config-schemas.ts";

const RELIABILITY_CONFIG = ".shipwright/reliability.yml";

export interface ReliabilityConfig {
  services: string[];
  thresholds: Record<string, number>;
}

/** Null when the repo has no file. Throws on an invalid one, without values. */
export function loadReliabilityConfig(repo: string): ReliabilityConfig | null {
  const path = join(repo, RELIABILITY_CONFIG);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const errors = validateText(
    RELIABILITY_CONFIG,
    text,
    loadSchema("reliability"),
  );
  if (errors.length > 0)
    throw new Error(
      `${RELIABILITY_CONFIG}: ${errors.map((e) => `${e.field} ${e.message}`).join("; ")}`,
    );
  const doc = yaml.load(text) as {
    services: string[];
    thresholds?: Record<string, number>;
  };
  return {
    services: doc.services,
    thresholds: doc.thresholds ?? {},
  };
}
