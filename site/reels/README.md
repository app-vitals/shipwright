# Reels

Narrated explainer decks shown on docs pages with the `Reel` component
(`site/src/components/Reel.astro`). Each reel is one HTML file holding the
slides and the player, plus a folder of narration clips beside it.

| File | What it is |
|---|---|
| `site/reels/<name>.sizzle.json` | The source: slides and narration. Edit this. |
| `site/public/reels/<name>.sizzle.html` | The built reel, served at `/reels/<name>.sizzle.html`. Never edit by hand. |
| `site/public/reels/<name>/NN.m4a` | The reel's narration clips, one per slide layer, loaded only when played. Built with the reel. |

## Building a reel

Reels are built with the `sizzle` plugin's build script, wrapped by
`site/scripts/build-reel.ts`, which also swaps the deck's default palette for
the brand tokens in `site/brand/tokens.json` so the reel passes `brand-lint`,
applies the brand rules from `site/brand/BRAND.md` (green as the hero colour,
navy text on green buttons, the display and label fonts), adds the Shipwright
Harness logo to the top bar and the start screen, and
writes the narration out as audio files instead of embedded base64:

```bash
cd site
SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts <name>
```

### The voice

Every reel is narrated in one voice: the reference Mac's system voice. It is a system voice
that cannot be selected by name, so reels are built on that Mac. Before building, the script
speaks the test sentence in `voice.json` and refuses to continue unless the audio matches a
recorded fingerprint, so a changed system voice or a different machine cannot ship a reel that
sounds different. Do not pass `--final`.

To change the voice on purpose, run `bun scripts/build-reel.ts --record-voice` and then rebuild
every reel so they all match.

## Showing a reel on a docs page

```mdx
import Reel from '../../components/Reel.astro'

<Reel name="<name>" title="What the reel explains" length="3 to 5 min" />
```

Built reels are generated output: `site/public/reels/` is excluded from Biome
(see `biome.json`), the same as `site/dist`. Fix problems in the source deck or
in the build script, never in the built file.

## The standard and the procedure

`.claude/skills/feature-help/` holds the four-part standard for a feature's help (tooltip, link,
docs entry, reel), the step-by-step procedure, the reel outline, and the brief for the
independent claims review. Follow it for every new reel.

Checks that need no judgment are scripted: `scripts/reels.unit.test.ts` (built, branded, five
minutes or less, slide and narration limits, banned phrases from `tone-rules.json`) and
`site/tests/reels.spec.ts` (served, plays to the last slide, embedded on its docs page). Both
read the list of reels from this folder, so a new reel needs no test changes.

## Rules

- A reel explains one feature: what it is, how it works, and how to extend it, in five minutes or less.
- The reel and the docs section it sits in must agree. When the feature changes, update both.
- Write every claim from the current source (the command file and its references), not from memory.
- This repository is public: no client names, internal hostnames or secrets in slides or narration.
