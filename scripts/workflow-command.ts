/**
 * scripts/workflow-command.ts
 *
 * Escaping for GitHub Actions workflow commands (`::error ...::...`). No
 * imports, so CI jobs that skip the dependency install can use it.
 */

/** Escape message data for a workflow command. */
export function escapeData(s: string): string {
  return s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escape a workflow command property value (also `:` and `,`). */
export function escapeProperty(s: string): string {
  return escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
}
