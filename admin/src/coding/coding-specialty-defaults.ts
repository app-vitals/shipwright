/**
 * admin/src/coding/coding-specialty-defaults.ts
 *
 * The coding agent's default system crons, tools and plugin, supplied as code
 * through the AdminExtension specialtyDefaults() hook (CET-4.1). These are the
 * source of truth now that specialties/coding/manifest.yaml is retired (CET-4.2);
 * coding-specialty-defaults.unit.test.ts pins them.
 */

import type {
  SpecialtyDefaultCron,
  SpecialtyDefaults,
} from "@app-vitals/agent-admin/boot";
import { SPECIALIST_TYPE } from "@app-vitals/agent-lib/specialist-type";
import { loopCronHelp } from "./loop-cron-docs.ts";

export const CODING_SPECIALTY_NAME = "coding";

/** Adds the tooltip help from the loop-cron catalogue, when the cron has an entry. */
function withHelp(cron: SpecialtyDefaultCron): SpecialtyDefaultCron {
  const help = loopCronHelp(cron.name);
  return help ? { ...cron, help } : cron;
}

const CODING_CRONS: readonly SpecialtyDefaultCron[] = [
  {
    name: "shipwright-plan",
    schedule: "* * * * *",
    prompt: "/shipwright:plan-session",
    silent: true,
    enabled: false,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-dev-task",
    schedule: "* * * * *",
    prompt: "/shipwright:dev-task",
    silent: true,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-patch",
    schedule: "* * * * *",
    prompt: "/shipwright:patch",
    silent: true,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-review",
    schedule: "* * * * *",
    prompt: "/shipwright:review",
    silent: true,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-merge",
    schedule: "* * * * *",
    prompt: "/shipwright:merge",
    silent: true,
    enabled: false,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-command",
    schedule: "* * * * *",
    prompt: "/shipwright:dev-command",
    silent: true,
    enabled: true,
    parentCron: "shipwright-loop",
  },
  {
    name: "shipwright-loop",
    schedule: "* * * * *",
    prompt:
      "internal: dispatched via handleLoopCronRequest, not run through Claude",
    silent: true,
    enabled: false,
  },
  {
    name: "learn-dream",
    schedule: "0 3 * * 0",
    prompt: "/shipwright:learn-dream --since 14d",
    preCheck: "shipwright:check-learn-dream.ts",
    silent: true,
    enabled: false,
  },
  {
    name: "leak-patrol",
    schedule: "0 2 * * *",
    prompt: "/shipwright:leak-scan --cron leak-patrol",
    silent: true,
    enabled: false,
  },
];

export const CODING_SPECIALTY_DEFAULTS: SpecialtyDefaults = {
  crons: CODING_CRONS.map(withHelp),
  // Taken from the platform's specialist type, not a hand-written list. Omitting
  // this field would seed zero tools whenever SHIPWRIGHT_DEFAULT_AGENT_TYPE
  // overrides the name "coding", because the platform only falls back to the
  // specialist type for that name (tryGetType), and scripts/seed-dev-agent.ts
  // reads `defaults.tools ?? []` directly.
  tools: SPECIALIST_TYPE.tools,
  plugins: ["shipwright"],
};

/** The extension's specialtyDefaults() hook: coding's defaults, nothing else. */
export function codingSpecialtyDefaults(
  specialty: string,
): SpecialtyDefaults | undefined {
  return specialty === CODING_SPECIALTY_NAME
    ? CODING_SPECIALTY_DEFAULTS
    : undefined;
}
