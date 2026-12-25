/**
 * plugins/shipwright/scripts/sast-ingest.ts
 *
 * Parse SARIF 2.1.0 (CodeQL and Semgrep shaped) from a named CI artifact and map
 * each result to a security-class-catalog class by the rule's CWE and OWASP tags.
 * Contract `sast_class_overrides` (rule id -> class id) win; unmapped results fall
 * back to the generic `sast-unmapped` class carrying the tool's own rule id.
 * Findings keep the tool's severity. Results whose class is below the default
 * precision tier are recorded only when the contract opts in (`precision_opt_in`).
 * Unparseable input is a skip, never a crash: it resolves nothing.
 *
 * Artifact discovery (`gh run list` / `gh run download`) is documented in the
 * security-scan skill, Step 3.8. CLI: `bun sast-ingest.ts <sarif-dir> [repo-dir]`.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as yaml from "js-yaml";
import {
  loadSecurityContract,
  type SecurityContract,
} from "./security-contract";

export const FALLBACK_CLASS = "sast-unmapped";

export interface CatalogClass {
  id: string;
  owasp: string;
  cwe: string[];
  detection: string;
  precision: "high" | "medium" | "opt-in";
}
export interface SastCatalog {
  owasp_edition?: string | number;
  classes: CatalogClass[];
}

export type Severity = "critical" | "high" | "medium" | "low";

export interface SastFinding {
  ruleId: string;
  tool: string;
  classId: string;
  /** False for the generic fallback class. */
  mapped: boolean;
  severity: Severity;
  file: string;
  line: number;
  description: string;
}

export interface IngestOptions {
  catalog: SastCatalog;
  contract?: SecurityContract | null;
  /** Scan tier: `medium` also records medium-precision classes. */
  tier?: "high" | "medium";
}

export interface IngestResult {
  status: "ok" | "skipped";
  reason?: string;
  findings: SastFinding[];
  droppedBelowTier: number;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const skipped = (reason: string): IngestResult => ({
  status: "skipped",
  reason,
  findings: [],
  droppedBelowTier: 0,
});

function severityOf(rule: Obj | undefined, level: unknown): Severity {
  const props = rule && isObj(rule.properties) ? rule.properties : {};
  const score = Number.parseFloat(String(props["security-severity"] ?? ""));
  if (!Number.isNaN(score)) {
    if (score >= 9) return "critical";
    if (score >= 7) return "high";
    if (score >= 4) return "medium";
    return "low";
  }
  // SARIF 2.1.0 §3.27.10: an absent result level falls back to the rule's
  // defaultConfiguration.level, then "warning".
  const ruleCfg =
    rule && isObj(rule.defaultConfiguration) ? rule.defaultConfiguration : {};
  const effective = level ?? ruleCfg.level ?? "warning";
  if (effective === "error") return "high";
  if (effective === "warning") return "medium";
  return "low";
}

function tagsOf(rule: Obj | undefined): string[] {
  const props = rule && isObj(rule.properties) ? rule.properties : {};
  return Array.isArray(props.tags) ? props.tags.map(String) : [];
}

export function cweIds(tags: string[]): string[] {
  const out = new Set<string>();
  for (const t of tags) {
    const m = /cwe[-_/ ]?0*(\d+)/i.exec(t);
    if (m) out.add(`CWE-${m[1]}`);
  }
  return [...out];
}

/** Only tags with no year, or the catalog's OWASP edition, map to catalog ids. */
export function owaspIds(tags: string[], edition?: string): string[] {
  const out = new Set<string>();
  for (const t of tags) {
    const m = /(?:^|[^A-Za-z0-9])(A(?:0[1-9]|10))(?::(\d{4})|\b)/.exec(t);
    if (!m || !/owasp|:\d{4}/i.test(t)) continue;
    if (m[2] && edition && m[2] !== edition) continue;
    out.add(m[1]);
  }
  return [...out];
}

/** Prefer sast-mapped classes, then catalog order. */
function pick(cands: CatalogClass[]): CatalogClass | undefined {
  return cands.find((c) => c.detection === "sast-mapped") ?? cands[0];
}

function classify(
  tags: string[],
  catalog: SastCatalog,
): CatalogClass | undefined {
  const cwes = cweIds(tags);
  const byCwe = pick(
    catalog.classes.filter((c) => c.cwe.some((w) => cwes.includes(w))),
  );
  if (byCwe) return byCwe;
  const owasp = owaspIds(
    tags,
    catalog.owasp_edition === undefined
      ? undefined
      : String(catalog.owasp_edition),
  );
  return pick(
    catalog.classes.filter(
      (c) => c.detection === "sast-mapped" && owasp.includes(c.owasp),
    ),
  );
}

export function ingestSarif(text: string, opts: IngestOptions): IngestResult {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return skipped(`unparseable SARIF: ${(e as Error).message}`);
  }
  if (!isObj(doc) || !Array.isArray(doc.runs))
    return skipped("not a SARIF document (no runs[])");

  const overrides = isObj(opts.contract?.sast_class_overrides)
    ? (opts.contract?.sast_class_overrides as Record<string, unknown>)
    : {};
  const optIn = new Set(
    Array.isArray(opts.contract?.precision_opt_in)
      ? (opts.contract?.precision_opt_in as string[])
      : [],
  );
  const byId = new Map(opts.catalog.classes.map((c) => [c.id, c]));
  const tier = opts.tier ?? "high";

  const findings: SastFinding[] = [];
  let droppedBelowTier = 0;

  for (const run of doc.runs) {
    if (!isObj(run)) continue;
    const driver =
      isObj(run.tool) && isObj(run.tool.driver) ? run.tool.driver : {};
    const tool = typeof driver.name === "string" ? driver.name : "unknown";
    const rules = Array.isArray(driver.rules) ? driver.rules : [];
    const extensions =
      isObj(run.tool) && Array.isArray(run.tool.extensions)
        ? run.tool.extensions
        : [];
    // Rules of a component: index 0.. of driver, or of tool.extensions[i].
    const rulesOf = (comp: unknown): unknown[] =>
      isObj(comp) && Array.isArray(comp.rules) ? comp.rules : [];
    const findRule = (res: Obj, ruleId: string): Obj | undefined => {
      const ref = isObj(res.rule) ? res.rule : {};
      const tc = isObj(ref.toolComponent) ? ref.toolComponent : {};
      const idx =
        typeof res.ruleIndex === "number"
          ? res.ruleIndex
          : typeof ref.index === "number"
            ? ref.index
            : -1;
      const extIdx = typeof tc.index === "number" ? tc.index : -1;
      const comps: unknown[] = [];
      if (extIdx >= 0) comps.push(extensions[extIdx]);
      else if (typeof tc.name === "string")
        comps.push(extensions.find((e) => isObj(e) && e.name === tc.name));
      comps.push({ rules }, ...extensions);
      for (const c of comps) {
        const list = rulesOf(c);
        const hit = list[idx];
        if (idx >= 0 && isObj(hit) && hit.id === ruleId) return hit;
      }
      for (const c of comps) {
        const hit = rulesOf(c).find((r) => isObj(r) && r.id === ruleId);
        if (isObj(hit)) return hit;
      }
      return undefined;
    };
    const results = Array.isArray(run.results) ? run.results : [];
    for (const res of results) {
      if (!isObj(res)) continue;
      const ruleId = String(
        res.ruleId ?? (isObj(res.rule) ? res.rule.id : undefined) ?? "unknown",
      );
      const rule = findRule(res, ruleId);

      const overrideId = overrides[ruleId];
      let cls: CatalogClass | undefined;
      let classId = FALLBACK_CLASS;
      let mapped = false;
      if (typeof overrideId === "string" && overrideId !== "") {
        cls = byId.get(overrideId);
        classId = overrideId;
        mapped = true;
      } else {
        cls = classify(tagsOf(rule), opts.catalog);
        if (cls) {
          classId = cls.id;
          mapped = true;
        }
      }

      const precision = cls?.precision ?? "high";
      const belowTier =
        precision === "opt-in" || (precision === "medium" && tier === "high");
      if (belowTier && !optIn.has(classId)) {
        droppedBelowTier++;
        continue;
      }

      const loc =
        Array.isArray(res.locations) && isObj(res.locations[0])
          ? res.locations[0]
          : {};
      const phys = isObj(loc.physicalLocation) ? loc.physicalLocation : {};
      const art = isObj(phys.artifactLocation) ? phys.artifactLocation : {};
      const region = isObj(phys.region) ? phys.region : {};
      const msg =
        isObj(res.message) && typeof res.message.text === "string"
          ? res.message.text
          : "";
      findings.push({
        ruleId,
        tool,
        classId,
        mapped,
        severity: severityOf(rule, res.level),
        file: typeof art.uri === "string" ? art.uri : "",
        line: typeof region.startLine === "number" ? region.startLine : 0,
        description: `${ruleId}: ${msg}`.trim(),
      });
    }
  }
  return { status: "ok", findings, droppedBelowTier };
}

/** Ingest every `*.sarif` / `*.sarif.json` in a downloaded artifact directory. */
export function ingestDir(dir: string, opts: IngestOptions): IngestResult {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /\.sarif(\.json)?$/i.test(n));
  } catch (e) {
    return skipped(`artifact directory unreadable: ${(e as Error).message}`);
  }
  if (names.length === 0) return skipped("no SARIF file in artifact");
  const merged: IngestResult = {
    status: "ok",
    findings: [],
    droppedBelowTier: 0,
  };
  let okCount = 0;
  for (const n of names) {
    const r = ingestSarif(readFileSync(join(dir, n), "utf8"), opts);
    if (r.status === "ok") okCount++;
    merged.findings.push(...r.findings);
    merged.droppedBelowTier += r.droppedBelowTier;
  }
  // Any unparseable file makes the read inconclusive: it must resolve nothing.
  return okCount === names.length
    ? merged
    : skipped("unparseable SARIF in artifact");
}

if (import.meta.main) {
  const dir = process.argv[2];
  const repoDir = process.argv[3] ?? ".";
  if (!dir) {
    console.error("usage: sast-ingest.ts <sarif-dir> [repo-dir]");
    process.exit(2);
  }
  const catalogPath = join(
    dirname(import.meta.path),
    "../references/security-class-catalog.yml",
  );
  const catalog = existsSync(catalogPath)
    ? (yaml.load(readFileSync(catalogPath, "utf8")) as SastCatalog)
    : { classes: [] };
  const load = loadSecurityContract(repoDir);
  console.log(
    JSON.stringify(ingestDir(dir, { catalog, contract: load.contract })),
  );
}
