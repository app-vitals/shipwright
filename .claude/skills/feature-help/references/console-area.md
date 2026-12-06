# Console areas

A console area is a page or card of the admin console that a person opens to do a job: the
Tasks page, the Sessions page, an agent's Queue & Activity view. Its help is the same four
parts as any feature, placed where the area's term tooltips already point.

## The nine areas

| Area id | Glossary group | Covers |
|---|---|---|
| `queue-activity` | Queue & activity | An agent's Queue & Activity view |
| `tasks-overview` | Tasks | Tasks list, board, task detail, public board |
| `sessions-overview` | Sessions | Sessions list and detail, and the notification settings |
| `prs-overview` | PRs | PRs list and PR detail |
| `verification-checks` | Verification | The verification cards and their reasons |
| `system-crons` | System crons settings | The System Crons settings page (the patrols themselves have their own entries on the System Crons docs page) |
| `agent-detail-overview` | Agents | The agent detail page and its cards |
| `new-agent-overview` | Agents | The new-agent form |
| `settings-overview` | Settings | Settings and accounts |

An area whose id already exists in `help-catalogue.ts` keeps it; otherwise add the id from this
table. The glossary group's term entries stay exactly as they are.

## What replaces steps 2 to 4

**Tooltip.** One entry in `admin/src/coding/help-catalogue.ts`, `anchor` equal to the id. One or
two sentences: what the page is for, and the one thing a newcomer most needs to know about it.

**Docs entry.** An `<h3 id="<area id>">` section that is the *first* entry of the area's group
on `site/src/content/docs/admin-console-glossary.mdx`. If the id's section already exists
further down the group, move it to the top. Its first paragraph is the tooltip, word for word
(the drift guard checks this), followed directly by
`<Reel name="<area id>" title="..." length="3 to 4 min" />`, then these labelled parts:

- **What it shows:** the regions of the page, in the order a person sees them.
- **What you can do here:** the actions the page offers, and who may take them.
- **How to read it:** how to interpret the statuses, counts and badges, linking to the term
  entries below with in-page anchors instead of redefining them.
- **Where the data comes from:** which service or record backs the page, and how fresh it is
  (live, refreshed on a timer, computed on load).
- **Extending it:** a table of real settings, filters or API routes that change what the page
  shows. Omit the part entirely if there are none; never invent one.
- **Learn more:** the console walkthrough on `/docs/admin-console` and any deeper page.

**Header tooltip.** Render the area's tooltip beside the page or card title with
`renderHelpTip("<area id>", "<Title>")` from `help-catalogue.ts`, once per page, and extend that
page's existing unit or smoke test to assert it. Pages that live in the platform package
(`@app-vitals/agent-admin`: the agent detail page itself, the new-agent form, settings and
accounts) cannot be edited from this repository: for those, write the catalogue entry, docs
entry and reel, do not attempt the header tooltip, and say so in your notes.

**Reel deck.** `site/reels/<area id>.sizzle.json`, eight or nine slides:

| # | Slide | What it must do |
|---|---|---|
| 1 | What it is | The job this page does for the person opening it, and a three-box flow of where it sits (what feeds it, the page, what you do next) |
| 2 | A tour | The regions of the page, top to bottom, as a short numbered list |
| 3–5 | Reading it | The states, columns or badges that carry the meaning, one idea per slide. Use the page's real labels |
| 6 | Acting on it | What you can do from here, and what each action changes |
| 7 | When something looks off | A three or four row table: what you see, what it means, what to do |
| 8 | Shaping it | Real filters, settings or routes. Skip this slide if there are none |
| 9 | Where to start | The first thing to look at on this page, ending in a green takeaway callout |

## Sources to read

The page's renderer under `admin/src/coding/` (search for the page's title or route), the
service or API it reads from, the status and state definitions it displays, and the term
entries already in the area's glossary group. For a platform page, read the vendored platform
docs under `docs/platform/` and the package source under
`node_modules/@app-vitals/agent-admin/src/`. Every label, state name, count and limit in the
entry and the reel must match what the code renders.
