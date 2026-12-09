/**
 * plugins/shipwright/scripts/readiness-badge.ts
 *
 * README "agent readiness: Level N" badge line. `rewriteBadgeLine` is a pure
 * function; `badgeAssets` lists the six static images (one per level) and the
 * docs-folder path each is copied to. Nothing is fetched from outside the repo
 * and no file name or generated line carries an account or repo identifier.
 */

export const READINESS_LEVELS = [0, 1, 2, 3, 4, 5] as const;
export const BADGE_DOCS_DIR = "docs/readiness-badges";

/** Directory of the images inside the plugin, relative to the plugin root. */
const PLUGIN_ASSET_DIR = "assets/readiness-badges";

/** Marker making the badge line recognisable on later runs. */
const BADGE_MARKER = "agent readiness: Level ";
/** The badge image, with its optional `[…](url)` link wrapper. */
const BADGE_IMAGE_SRC = String.raw`!\[agent readiness: Level \d\]\([^)]*\)`;
const BADGE_TOKEN_SRC = String.raw`(?:\[${BADGE_IMAGE_SRC}\]\([^)]*\)|${BADGE_IMAGE_SRC})`;
const BADGE_TOKEN_RE = new RegExp(BADGE_TOKEN_SRC);
/** A badge token plus trailing spaces, used to drop extra copies. */
const BADGE_TOKEN_TRAILING_RE = new RegExp(`${BADGE_TOKEN_SRC}[ \\t]*`, "g");

export interface BadgeAsset {
  level: number;
  /** Path of the image under the plugin root. */
  source: string;
  /** Path of the image under the target repo root. */
  destination: string;
}

const fileName = (level: number): string => `level-${level}.svg`;

export function badgeAssets(): BadgeAsset[] {
  return READINESS_LEVELS.map((level) => ({
    level,
    source: `${PLUGIN_ASSET_DIR}/${fileName(level)}`,
    destination: `${BADGE_DOCS_DIR}/${fileName(level)}`,
  }));
}

export function badgeLine(level: number, dashboardUrl?: string): string {
  const image = `![${BADGE_MARKER}${level}](${BADGE_DOCS_DIR}/${fileName(level)})`;
  const url = dashboardUrl?.trim();
  return url ? `[${image}](${url})` : image;
}

/**
 * Return `readme` with exactly one badge for `level`. An existing badge is
 * replaced in place, leaving any other content on its line (e.g. other badges)
 * intact; extra copies are removed. Otherwise a badge line is inserted
 * after the first heading (or at the top). With no level the text is returned
 * untouched. Idempotent.
 */
export function rewriteBadgeLine(
  readme: string,
  level: number | null | undefined,
  dashboardUrl?: string,
): string {
  if (level === null || level === undefined) return readme;
  if (!Number.isInteger(level) || level < 0 || level > 5) {
    throw new Error(`Invalid readiness level: ${level}`);
  }
  const eol = readme.includes("\r\n") ? "\r\n" : "\n";
  const line = badgeLine(level, dashboardUrl);
  const lines = readme.split(/\r?\n/);
  const first = lines.findIndex((l) => BADGE_TOKEN_RE.test(l));
  if (first !== -1) {
    // Only the badge token is touched: the first one is replaced in place,
    // extra copies are removed, and other content on those lines is kept. A
    // line is dropped only when removing copies leaves it empty.
    const out: string[] = [];
    let replaced = false;
    for (const l of lines) {
      if (!BADGE_TOKEN_RE.test(l)) {
        out.push(l);
        continue;
      }
      let removed = false;
      const next = l.replace(BADGE_TOKEN_TRAILING_RE, (m) => {
        if (replaced) {
          removed = true;
          return "";
        }
        replaced = true;
        return line + m.replace(BADGE_TOKEN_RE, "");
      });
      const kept = removed ? next.trimEnd() : next;
      if (kept.trim() !== "") out.push(kept);
    }
    return out.join(eol);
  }
  const heading = lines.findIndex((l) => /^#\s/.test(l));
  const at = heading === -1 ? 0 : heading + 1;
  const block = heading === -1 ? [line, ""] : ["", line];
  lines.splice(at, 0, ...block);
  return lines.join(eol);
}
