/**
 * Canonical booking destination for the discovery call.
 *
 * Single source of truth: imported by pages, layouts, and the Playwright specs
 * so a URL swap is one line here and the tests cannot drift from the source.
 */
export const BOOKING_URL = "https://vitals-os.com/cal/book/discovery";

/**
 * Crew application form (Kit-hosted landing page), linked out rather than
 * embedded: MESSAGING.md §4 forbids email capture on marketing surfaces.
 *
 * Single source of truth: imported by /crew and its Playwright spec.
 * TODO(CRW-2.1): null until the hosted Kit form exists (HUMAN STEP). While
 * null, /crew/ shows "Applications open soon" instead of the Apply button.
 * Set to the Kit URL with `utm_source=shipwrightharness&utm_content=crew_page`.
 */
export const CREW_APPLY_URL: string | null = null;

/**
 * Canonical GitHub repo URL.
 *
 * Single source of truth — was redeclared as a local const across multiple
 * pages and layouts; centralized here so a repo move is one line, not five.
 */
export const REPO_URL = "https://github.com/app-vitals/shipwright";

/**
 * Canonical plugin install commands (two steps: add the marketplace, then
 * install from it), one per line.
 *
 * Single source of truth — was redeclared as a local const across multiple
 * pages; centralized here so the commands cannot drift between pages.
 */
export const INSTALL_CMD_LINES = [
  "/plugin marketplace add app-vitals/shipwright",
  "/plugin install shipwright@shipwright",
] as const;

/** The install commands joined with a newline (paste/copy-ready). */
export const INSTALL_CMD = INSTALL_CMD_LINES.join("\n");

/**
 * The prompt a newcomer pastes into Claude Code to try Shipwright with nothing
 * but Docker: it starts the all-in-one `shipwright-local` image, waits for it,
 * opens the admin console and explains the next steps.
 *
 * Single source of truth. The README, docs/local-image.md and the docs pages
 * repeat it verbatim; local-quickstart.content.test.ts (repo root) fails when
 * any copy drifts from this one.
 */
export const LOCAL_TRY_PROMPT_LINES = [
  "Set up Shipwright Harness on this machine with Docker, then walk me through it.",
  "",
  "1. Check that Docker is running:",
  "     docker info",
  "   If Docker is missing or not running, stop and tell me how to install or",
  "   start it. Do not install it for me.",
  "",
  "2. Start Shipwright. If a container named shipwright-local already exists,",
  '   run "docker start shipwright-local" instead.',
  "     docker run -d --name shipwright-local --platform linux/amd64 \\",
  "       --pull always -v shipwright-local-data:/data \\",
  "       -p 127.0.0.1:3001:3001 -p 127.0.0.1:3460:3460 \\",
  "       -p 127.0.0.1:3002:3002 -p 127.0.0.1:3003:3003 \\",
  "       ghcr.io/app-vitals/shipwright-local:latest",
  "   The first run downloads about 1.3 GB, so tell me it can take 5 to 10 minutes.",
  "   If a port is already in use, tell me which one and stop.",
  "",
  "3. Wait until http://localhost:3001/health/ready answers. Allow 3 minutes.",
  "   If it never answers, show me the output of:",
  "     docker logs --tail 40 shipwright-local",
  "",
  "4. Open http://localhost:3001/admin/dev-login in my browser",
  "   (macOS: open, Linux: xdg-open, Windows: start).",
  "",
  "5. Then tell me, as a short list:",
  "   - I am signed in as a local admin. Authentication is off, so this is only",
  "     for trying Shipwright on my own machine.",
  "   - Next, create an agent at http://localhost:3001/admin/agents/new and fill",
  "     in the Claude Code OAuth Token or Anthropic API Key field. I will type",
  "     the key into the browser myself. Never ask me to paste a key into this",
  "     conversation.",
  "   - The agent starts by itself a few seconds later. Talk to it in the Chat tab.",
  "   - The metrics dashboard is at http://localhost:3460/dashboard.",
  "   - To stop it: docker stop shipwright-local",
  "   - To remove it and its data:",
  "     docker rm -f shipwright-local && docker volume rm shipwright-local-data",
] as const;

/** The local-trial prompt joined with newlines (paste/copy-ready). */
export const LOCAL_TRY_PROMPT = LOCAL_TRY_PROMPT_LINES.join("\n");

/** The local all-in-one image guide; link with campaign "local_image". */
export const LOCAL_IMAGE_URL =
  "https://github.com/app-vitals/shipwright/blob/main/docs/local-image.md";

/**
 * Canonical URL to the repo's LICENSE file.
 *
 * Single source of truth — was redeclared as a local const across multiple
 * pages and layouts; centralized here so a license-location change is one line.
 */
export const LICENSE_URL =
  "https://github.com/app-vitals/shipwright/blob/main/LICENSE";

/** The first-PR quickstart guide (CRQ-3.2); link with campaign "quickstart". */
export const QUICKSTART_URL =
  "https://github.com/app-vitals/shipwright/blob/main/docs/quickstart.md";

/**
 * Appends the STAR-1.1 UTM tracking params to a URL (REPO_URL in practice)
 * for a specific site placement, so a click on any star-ask CTA is
 * attributable in GitHub's referrer traffic. `content` differentiates by
 * placement (e.g. "hero", "social_proof", "docs", "try_it_cta"). `campaign`
 * defaults to "star_cta"; the quickstart links pass "quickstart".
 *
 * Centralized so the UTM scheme is one edit, not N call sites, and so it
 * cannot drift between the hero CTA, the social-proof CTA, the docs CTA,
 * and TryItCta.
 */
export function withUtm(
  url: string,
  content: string,
  campaign = "star_cta",
): string {
  const tagged = new URL(url);
  tagged.searchParams.set("utm_source", "shipwrightharness.com");
  tagged.searchParams.set("utm_medium", "site");
  tagged.searchParams.set("utm_campaign", campaign);
  tagged.searchParams.set("utm_content", content);
  return tagged.toString();
}

export interface NavLink {
  href: string;
  label: string;
}

/**
 * Canonical primary nav link set (desktop header nav + mobile nav panels).
 *
 * Single source of truth — was hand-rolled separately in BaseLayout and
 * DocsLayout, which let DocsLayout's copies drift and silently drop the
 * "vs Devin" and "Agent Model" links. Centralized here so every nav surface
 * renders the same list. D10-designated link (site/brand/MESSAGING.md D10) — one
 * "vs Devin" entry only, no additional claim text.
 */
export const PRIMARY_NAV_LINKS: NavLink[] = [
  { href: "/docs/introduction", label: "Docs" },
  { href: "/compare", label: "Compare" },
  { href: "/vs/devin", label: "vs Devin" },
  { href: "/agent-model", label: "Agent Model" },
  { href: "/story", label: "Story" },
];

/**
 * Hardcoded architecture page links for the DocsLayout sidebar.
 *
 * /agent-model and /service-architecture are standalone BaseLayout pages
 * outside the docs content collection. These links render in the sidebar's
 * Reference section, allowing readers to navigate from docs content to the
 * architecture pages. Single source of truth ensures the sidebar links stay
 * in sync with the actual routes.
 */
export const DOCS_SIDEBAR_SUPPLEMENTAL_LINKS: NavLink[] = [
  { href: "/agent-model", label: "Agent Model" },
  { href: "/service-architecture", label: "Service Architecture" },
];
