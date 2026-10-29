# Terminal aesthetic: proposal

Status: **proposal for owner review** (2026-10-30). Branch `terminal-ui`. Nothing changes in the default UI. Each direction can be previewed in the real app with `?theme=a|b|c`.

## 1. Brief
The owner wants the whole UI in an **ASCII / terminal-art aesthetic**. Assembly Line is used all day, mostly for reading long technical conversations and specs. So "terminal" here means the *discipline* of a good terminal app, not a costume:

- **One character grid.** All three faces have a 0.6 em advance, so `1ch` is the spacing unit and columns, trees and gutters line up.
- **Structure from text and rules:** framed panes with titles in the frame, `├─`/`└─` trees, a `❯`/`>`/`$` prompt, `[ bracketed ]` actions, `✓ ● ◐ ○ ✗` status glyphs, a braille spinner (`⠋⠙⠹…`), and diff-style `+ − ~` gutters.
- **Keyboard-first selection:** reverse video or a tinted bar with a `▸` marker, rather than hover cards and shadows.
- **Calm colour:** one accent; status colours only for status.

**What to avoid:**
- unreadable all-green CRT screens;
- fake scanlines or flicker everywhere;
- glow on body text;
- ASCII art drawn as images or as `<pre>` blocks that screen readers spell out;
- proportional glyphs mixed into aligned columns;
- decorative ASCII that carries no information.

**Rules kept from `docs/DESIGN.md`:**
- every behaviour, keyboard path and ARIA role stays the same;
- glyphs are decorative, in CSS pseudo-elements or marked `aria-hidden`;
- colour still means something;
- AA contrast in every theme (§6).

## 2. Three directions

| | A · Modern TUI | B · Phosphor | C · Paper terminal |
|---|---|---|---|
| **References** | lazygit, btop, Charm tools (glow, gum) | Amber VT220 / IBM 3270 CRT | Line printer, `man` pages, green-bar paper |
| **Mood** | Calm, contemporary, dense | Nostalgic, focused, high contrast | Bookish, editorial, quiet |
| **Scheme** | Follows system light/dark (dark is the hero) | Dark only (a phosphor screen has no light mode) | Light first; dark "carbon" variant |
| **Interface face** | JetBrains Mono | IBM Plex Mono (IBM terminal lineage, already bundled) | Courier Prime (typewriter/printer) |
| **Documents** | Mono (JetBrains Mono, 14/23, 76ch) | Mono (Plex Mono, 14/23, 76ch) | **Proportional** IBM Plex Serif (16/27), headings in mono man-page style |
| **Corners** | Rounded panes (8px, like Charm's `╭╮`), 3px controls | Square | Square |
| **Accent** | Teal `#6CC4C4` (light: `#13757A`) | Amber `#FFB000` | Ink blue `#1F3E8C` (dark: `#9DB4F0`) |
| **Selection** | Teal-tinted bar with `▸` | Full reverse video (black on amber) with `▸` | Reverse video (paper on ink) with `»` |
| **Prompt** | `❯` | `>` | `$` |
| **Signature** | Dimmed markdown `#` before document headings | Upper-case amber headings with a faint glow (headings only), double-ruled dialogs with an amber title bar | Green-bar banding on tables, man-page section headings, a ruled document title |

### Palettes
- **A (dark):** desk `#0B0D10`, canvas `#12151A`, surface `#181C22`, line `#262B33` / `#3A414C`, ink `#D8DCE2` / `#9097A1` / `#7F8690`, accent `#6CC4C4`, approved `#8CC98A`, draft `#E2BC66`, danger `#E8806E`.
- **A (light):** desk `#E9EBEE`, canvas `#FAFAFA`, ink `#1C2027` / `#5A616B` / `#686F79`, accent `#13757A`.
- **B:** desk `#090806`, canvas `#100E0A`, line `#2E2717` / `#4A3F25`, ink `#F3DDB5` (warm off-white, *not* amber, for long reading) / `#BFA273` / `#94794D`, accent and titlebar `#FFB000`, approved `#B5D67A`, danger `#FF7A59`.
- **C (light):** desk `#E6E7E1`, paper `#F8F8F5`, green bar `#E9F0E4`, ink `#161714` / `#4F514A` / `#6C6E66`, accent `#1F3E8C`, approved `#2E6B33`, draft `#8C5A08`, danger `#A3241B`. This deliberately avoids the cream-and-terracotta cliché.
- **C (dark "carbon"):** canvas `#1A1B18`, ink `#E9E8E1`, accent `#9DB4F0`.

### Mono or proportional for documents?
Reading a long spec in monospace is measurably slower: more line breaks and less word-shape. A terminal look, though, is strongest when everything is on one grid.
- **A and B** keep documents in mono at a slightly larger size and wider measure. Specs here are technical: tables, identifiers, code. Mono serves those well, and the look stays consistent.
- **C** shows the alternative: chrome and chat in mono, document prose in IBM Plex Serif.

This is the main open question for the owner (§8).

### Shared grammar (all directions)
- **Frames:** each pane is a window with a numbered title in its border (`[1] workspace`, `[2] discussion`, `[3] pane`), lazygit-style. Frames are CSS borders whose weight matches the box-drawing glyphs, so they stay sharp at every zoom and aren't read aloud.
- **Box-drawing glyphs** (`─ │ ├ └ ═`) appear only in text structures: the sidebar tree, the roadmap rail and the org chart.
- **Status glyphs:**

  | Glyph | Meaning |
  |---|---|
  | `✓` | done or approved |
  | `●` | open or active |
  | `◐` | in progress or wrapping up |
  | `◑` | in review |
  | `○` | not started or ended |
  | `▸` | ready or selected |
  | `✗` | dropped or error |
  | `⠋…⠏` | running (spinner) |
  | `☁` / `⌂` | cloud / local |
- **Actions:**
  - Primary: reverse-video block.
  - Secondary: `[ Finish ]`.
  - Links: underlined.
  - Text buttons carry no pictograms; icon-only buttons keep theirs.
- **Motion:**
  - The braille spinner on running work.
  - No cursor blink, no typing effects, no scanlines.
  - `prefers-reduced-motion` stops the spinner.
- **Density:** row height 26px (controls) / 20px (UI text) / 22px (chat). Spacing in `ch` horizontally and on the 4px grid vertically.

## 3. Component mapping

| Component | A · Modern TUI | B · Phosphor | C · Paper terminal |
|---|---|---|---|
| Project switcher | `◆ Billing Platform ▾`, bold | `█ Billing Platform ▾` | `§ Billing Platform ▾` |
| Groups and discussions | `# Payments`, then a tree of discussions `├─ ● Invoice generation`, `└─ New discussion`; selected row tinted | Same tree, selected row reverse video (amber) | Same tree, selected row reverse video (ink) |
| Agent message | `[CL] Claude  Technical Lead  2:59 PM ┄┄┄┄` (header with a dashed rule), text beneath on the 1ch grid | Same, name in upper case, solid rule | Same, dotted rule |
| Owner message | Prompt line `❯ @Claude review the spec`; no bubble | `> …` with amber glow on the prompt glyph only | `$ …` |
| Markdown in chat | `## Heading` with dimmed hashes, `•` bullets, `>` quotes, boxed tables, code boxes titled `─ sql` | Upper-case amber headings | Green-bar tables |
| Activity line | `⠙ GPT is replying │ Claude next │ auto turns 2 of 4  [ Stop ]` above a dashed rule | Same, amber spinner | Same |
| Composer | `To: [CL] Claude ▾` over a framed input with the prompt glyph | `>` prompt | `$` prompt |
| Menus, selects, popovers | Framed boxed list, no blur shadow; active row tinted with `▸`; check `✓` at the end of the row; dashed separators | Reverse-video active row | Reverse-video active row with `»` |
| Dialogs | Framed window, title bar `■ Group settings`, dashed footer rule | **Double-ruled** frame (`═║`), solid amber title bar | Square frame, ink title bar text on surface |
| Tabs | `Review (9)  Documents …`, selected tab as a tinted block | Selected tab reverse video | Selected tab reverse video |
| Status | `✓ Approved`, `● Draft`, `◑ In review`, `✗ Error` (glyph plus word in status colour) | Same | Same |
| Document pane | Mono, `# Title` with a dimmed hash | Mono, upper-case amber headings | Serif body, man-page headings, ruled title |
| Changes view | Diff gutter: `+` (added, green tint), `-` (removed, red), `~` (changed, amber), and `@@ added @@` labels | Same | Same |
| Review queue | Groups headed `── Knowledge`, dashed row rules, `[ Approve ]` per item, reverse-video Approve all | `═` section marks | Man-page `INVOICE GENERATION` headings |
| **Roadmap** (upcoming) | Vertical rail of phase nodes `● ◐ ○` joined by a line; items as a CLI task list with `✓` and ~~strike-through~~ for done, `◐` in progress, `▸` ready, `○` specified, `·` planned, `✗` dropped; "Next up" box; per-phase `3/8 done`, phase targets | Amber rail | Ink rail |
| **Org chart** (upcoming) | Indented tree with `├──`/`└──`. Each node: state glyph (`⠋` running, `✓` done, `◐` waiting), name, model, effort, `⌂ local` / `☁ cloud`, current task, `⏱ elapsed`, `Σ tokens`, `transcript ›`; summary bar with agent count, running count, tokens and 5-hour limit | Same | Same |

## 4. Mock-ups (direction A)

### Main chat screen
```
─[1] workspace ──────────╮ ─[2] discussion ─────────────────────────────────────────╮ ─[3] pane ────────────────────────╮
│ ◆ Billing Platform ▾ + │ │ ~/# Payments  Invoice generation  GP CL [Only who I address▾] [Finish] ▣9 ⋯ │ │ Review(9) [Documents] Knowledge … │
│ / Search Billing Plat…  │ ├────────────────────────────────────────────────────────────┤ ├────────────────────────────────────┤
│ # Payments              │ │ [CL] Claude  Technical Lead  2:59 PM ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄ │ │ Invoicing spec              ▾  +  │
│ ├─ ● Invoice generati…  │ │      ## What changes in the data model                       │ │ Invoicing spec                  ⋯ │
│ └─ New discussion       │ │      1. Attempt gains rubric_version_id                       │ │ ✓ Approved                  Edit │
│                         │ │      ┌────────────┬──────────────┬─────────────┐               │ │                                   │
│                         │ │      │ Concern    │ Today        │ Proposed    │               │ │ # Invoicing                       │
│                         │ │      ├────────────┼──────────────┼─────────────┤               │ │ ## Usage events                   │
│                         │ │      │ Re-scoring │ Overwrites   │ New row     │               │ │ Events are immutable and          │
│                         │ │      └────────────┴──────────────┴─────────────┘               │ │ idempotent by event id.           │
│                         │ │  ❯ @Claude Sanity-check the backfill plan.                   │ │                                   │
│                         │ │ ⠙ Claude is replying │ auto turns 1 of 4          [ Stop ]   │ │                                   │
│                         │ │ To: [CL] Claude ▾                                            │ │                                   │
│                         │ │ ╭──────────────────────────────────────────────────────────╮ │ │                                   │
│                         │ │ │ ❯ Message Claude…                                      → │ │ │                                   │
╰─────────────────────────╯ ╰──────────────────────────────────────────────────────────────╯ ╰────────────────────────────────────╯
```

### Roadmap tab
```
 Next up: Rubric versioning → Backfill rubric_version_id → Attempt history view (review)

 ● P̶h̶a̶s̶e̶ ̶1̶ ̶·̶ ̶F̶o̶u̶n̶d̶a̶t̶i̶o̶n̶s̶                                   4/4 done
 │   ✓ A̶u̶t̶h̶ ̶&̶ ̶r̶o̶l̶e̶s̶                                        Done
 │   ✓ Q̶u̶e̶s̶t̶i̶o̶n̶ ̶b̶a̶n̶k̶                                       Done
 │
 ◐ Phase 2 · Assessment engine                               3/8 done
 │   ◐ Question versioning                             In progress
 │       ✓ I̶m̶m̶u̶t̶a̶b̶l̶e̶ ̶q̶u̶e̶s̶t̶i̶o̶n̶ ̶v̶e̶r̶s̶i̶o̶n̶s̶                       Done
 │       ◐ Rubric versioning                    ← next  In progress
 │       ▸ Backfill rubric_version_id                        Ready
 │   ○ Scoring API                                       Specified
 │   ◑ Attempt history view                              In review
 │   · Partial credit (multi-select)                       Planned
 │   ✗ P̶r̶o̶c̶t̶o̶r̶i̶n̶g̶ ̶l̶o̶c̶k̶d̶o̶w̶n̶                                Dropped
 │
 ○ Phase 3 · Analytics                       target Q2 2027 · 0/3 done
     · Teacher dashboard                                   Planned
```

### Org chart tab
```
 5 agents   4 running   298k tokens today   5-hour limit 41%

 ⠙ CTO  claude-opus-5-5  high  ⌂ local
   Coordinating Phase 2 · reviewing ticket AL-41
   ⏱ 2h 14m   Σ 182.4k tokens   transcript ›
   ├── ⠙ worker · AL-41 rubric versioning  claude-opus-5-5  high  ⌂ local
   │     Editing src/scoring/rubric.ts
   │     ⏱ 23m 05s   Σ 61.2k tokens   transcript ›
   │     ├── ⠙ subagent · test writer  claude-sonnet-5-5  medium  ⌂ local
   │     └── ✓ subagent · explorer     claude-haiku-5-5   low     ⌂ local
   ├── ⠙ worker · AL-43 backfill job  claude-sonnet-5-5  medium  ☁ cloud
   └── ◐ reviewer · AL-39 attempt history  gpt-6.1-sol  high  ⌂ local
         Waiting for your merge approval
```

### Menu open (mode)
```
 [ Only who I address ▾ ]
 ╭─────────────────────────────────────────────╮
 │▸ Only who I address                       ✓ │
 │   Agents answer you; their questions to     │
 │   each other wait for your click.           │
 │  Let them discuss                           │
 │   Agents can ask each other, up to a limit. │
 │  Until they agree                           │
 │   Continues until they agree, need you,     │
 │   or reach the ceiling.                     │
 │┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄│
 │ Automatic turns per message      [ − 4 + ]  │
 ╰─────────────────────────────────────────────╯
```

### Dialog (B, double-ruled)
```
 ╔═════════════════════════════════════════════════════════╗
 ║■ Group settings  Payments                            ✕ ║   ← amber title bar
 ╠═════════════════════════════════════════════════════════╣
 ║ [Participants]  This discussion  Group defaults         ║
 ║ ─────────────────────────────────────────────────────── ║
 ║ [GP] GPT  @GPT  ChatGPT                                  ║
 ║ Name ┌──────────────────┐  Role title ┌────────────────┐ ║
 ║      │ GPT              │             │ Product Manager│ ║
 ║      └──────────────────┘             └────────────────┘ ║
 ║ Model ┌───────────────────────────┐ Effort ┌──────────┐  ║
 ║       │ Fake Large   fake-large ▾ │        │ High   ▾ │  ║
 ║       └───────────────────────────┘        └──────────┘  ║
 ║ ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄ ║
 ║                                       [ Save changes ]  ║
 ╚═════════════════════════════════════════════════════════╝
```

## 5. Prototype and screenshots
- **Preview in the running app:**
  - `http://127.0.0.1:4317/?theme=a`, `?theme=b` or `?theme=c`. The choice is kept for that browser tab while you navigate.
  - `?theme=off` returns to the current UI.
  - Two extra pane tabs, **Roadmap** and **Org chart**, appear only in the preview. They hold mock data and are marked "preview — mock data".
- **Scope:** shell, sidebar and switcher, chat (messages, owner prompt, markdown, tables, code), activity line, composer, header, menus, listboxes, popovers, dialogs, tabs, status, document pane and changes view, Review tab, Knowledge, Sources, and both mocks. It is presentation only: `web/src/styles/term/*.css`, `web/src/termPreview.ts`, plus `web/src/components/TermPreview.tsx` for the mocks.
- **Screenshots:** `.tmp/shots/term-{current,a,b,c}-{chat, chat-running, doc, menu-open, switcher-open, popover, dialog, review, roadmap-mock, orgchart-mock, 1280}.png`, plus `-dark` and `-dark-roadmap` for A and C. For "current", the roadmap and org-chart shots show the normal pane, because the mock tabs exist only in the preview.

## 6. Accessibility
- **Contrast:** checked against WCAG for the tertiary ink, accents, selection and status colours in every scheme. All are ≥ 4.5:1. For example:
  - A-dark ink-3 is 4.98;
  - B selection is 10.5;
  - C draft is 5.5.
- **Glyphs:** status, tree and spinner glyphs are CSS `content` or `aria-hidden`. Every status keeps its word ("Approved", "In review"), and the roadmap and org-chart mocks are real nested lists.
- **Focus and motion:** a visible 1px accent outline on every control; reduced motion stops all spinners.

## 7. Recommendation
**A · Modern TUI**, possibly taking C's proportional-document option (open question 1).
- **Feels like a tool, not a costume.** Framed panes, keyboard-style selection and CLI task lists are how lazygit and Claude Code already look to the owner. That fits a product whose next features (roadmap, org chart) are CLI-shaped by nature.
- **Light and dark.** It follows the system setting with both schemes tuned, so it's usable all day in any light. B is dark only; C is light first.
- **Quiet accent.** Teal doesn't fight the status colours, so ✓ green, ◐ amber and ✗ red stay meaningful. B's amber clashes with "draft" amber by design, so B has to lean on glyphs.
- **Cheapest to finish.** Most of it is the shared layer.

B is the most atmospheric and best for night use, but long dark-amber sessions tire the eye. C is the most readable for long specs and the most distinctive, but its typewriter face is less crisp at 12–13px chrome sizes.

**Effort to make the chosen direction the real UI:** about 2–3 days. That covers:
1. Promote its tokens and CSS from the preview into the main stylesheet, and delete the other two directions and the `?theme` switch.
2. A pass over every remaining screen: New group, Project settings, Finish sheet, Sources detail, History, Providers, and the narrow ≤900px layout.
3. Light and dark checks.
4. Build the real Roadmap and Org chart tabs on these patterns when those features land.

**Risks:**
- **Missing glyphs in the bundled fonts:** the @fontsource subsets don't include box-drawing or braille characters. On macOS they fall back to Menlo, which has the same 0.6em width, so alignment holds (verified in the screenshots). To support Windows or Linux, self-host the full JetBrains Mono woff2 (about 100KB), which includes them.
- **Animated spinner:** it uses CSS `content` keyframes, which work in Chromium. Browsers that don't animate `content` show a static `⠋`.

## 8. Open questions for the owner
1. **Documents:** mono everywhere (A and B), or proportional serif for document prose (as in C)?
2. **Light and dark:** dark-first with a tuned light mode (A), or a single scheme only?
3. **Accent:** teal (A), amber (B) or ink blue (C)? Any of them can be swapped onto the recommended direction.
4. **Pane labels:** keep the numbered titles (`[1] workspace`)? They could also become real `⌃1/⌃2/⌃3` focus shortcuts for the panes.
5. **Current UI:** keep it as a switchable "classic" theme, or replace it entirely?
