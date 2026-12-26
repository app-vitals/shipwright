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

Reels are built with the `sizzle` plugin's deck builder, wrapped by
`site/scripts/build-reel.ts`, which also swaps the deck's default palette for
the brand tokens in `site/brand/tokens.json` so the reel passes `brand-lint`,
applies the brand rules from `site/brand/BRAND.md` (green as the hero colour,
navy text on green buttons, the display and label fonts), adds the Shipwright
Harness logo to the top bar and the start screen, narrates every slide, and
writes the narration out as audio files beside the reel:

```bash
cd site
SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts <name>     # one reel
SIZZLE_PLUGIN_DIR=<path to the sizzle plugin> bun scripts/build-reel.ts --stale    # every out-of-date reel
```

The build runs on Linux and macOS and needs `ffmpeg`, plus Python 3.10 to 3.13 with the
narration packages:

```bash
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r site/scripts/reel-requirements.txt
export REEL_PYTHON=$PWD/.venv/bin/python
```

### You rarely need to build by hand

Each built reel carries a stamp of the deck source and voice it was built from, and
`scripts/reels.unit.test.ts` fails while that stamp is out of date. On a pull request from a
branch of this repository, the Reels workflow (`.github/workflows/reels.yml`) rebuilds every
out-of-date reel and commits the result to the branch, so editing a `.sizzle.json` and pushing
is enough. A pull request from a fork gets no such commit; a maintainer builds its reels.

### The voice

Every reel is narrated in one voice, set in `voice.json`: a voice of Kokoro, an open
(Apache-2.0) text-to-speech model that runs on a CPU. The build downloads the two model files
once (about 350 MB, into `~/.cache/shipwright-reel-voice`, or `REEL_VOICE_DIR`) and refuses a
file whose checksum does not match `voice.json`, so a reel sounds the same wherever it is built.

To change the voice on purpose, edit `voice.json`. That makes every reel out of date: rebuild
them all with `--stale` so they match.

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

Checks that need no judgment are scripted: `scripts/reels.unit.test.ts` (built from the current
source and voice, branded, five minutes or less, slide and narration limits, banned phrases from `tone-rules.json`) and
`site/tests/reels.spec.ts` (served, plays to the last slide, embedded on its docs page). Both
read the list of reels from this folder, so a new reel needs no test changes.

## Rules

- A reel explains one feature: what it is, how it works, and how to extend it, in five minutes or less.
- The reel and the docs section it sits in must agree. When the feature changes, update both.
- Write every claim from the current source (the command file and its references), not from memory.
- This repository is public: no client names, internal hostnames or secrets in slides or narration.
