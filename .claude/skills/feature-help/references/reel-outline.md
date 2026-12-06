# Reel outline

A reel is one `site/reels/<id>.sizzle.json` deck. The schema and the component classes you may
use in slide `html` are in the sizzle plugin's `references/deck-format.md`; read it first. Do
not write CSS, JavaScript or colour values.

## Shape

Eight or nine slides (ten at most), three of them with a "more detail" layer. Main narration
about 55 words a slide; detail narration 60 to 90 words. That lands near two and a half minutes
on the main track and under four with every layer opened.

| # | Slide | What it must do |
|---|---|---|
| 1 | What it is | One sentence a newcomer could repeat, and a three-box flow: input, the feature, output |
| 2 | Where it sits | Its place among related features, and what its switch does. If something else must also be on, say so here |
| 3 | What it picks up | The conditions under which it acts, as a short numbered list |
| 4–6 | How it works | The mechanism in two or three steps, one idea per slide |
| 7 | Outcomes | A three-row table: ran, no-op, failed. What a person sees in each case |
| 8 | How to shape it | A table of "you want / you change". Only real, existing extension points |
| 9 | When to turn it on | A timeline or short list, ending in a green takeaway callout |

Put the "how exactly" material in detail layers: the table behind a number, the edge cases, the
contract for replacing a part. Someone who never opens a detail layer must still get the whole
story.

## Rules that are easy to break

- **The slide shows, the narration tells.** Never read the slide aloud.
- **Every number, name and default comes from the source.** If the code says six attempts, the
  slide says six. If you cannot find it in the source, leave it out.
- **Detail narration stands alone.** It plays when the viewer opens the layer, so start it with
  "Here is ..." rather than continuing the main sentence.
- **One visual block or two per slide**, plus an optional one-line lead. No slide of paragraphs.
- **Slide ids** are kebab-case, unique, and not one of the player's own ids (`stage`, `counter`,
  `caption`, `progress`, `prev`, `next`, `play`, `detail`, `speed`, `captions`, `start`,
  `begin`, `begin-silent`).
- The existing reels under `site/reels/` are the reference for voice and density. Read two
  before writing a new one: `shipwright-dev-task` for a loop phase, `learn-dream` for a
  standalone cron.
