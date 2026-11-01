# Terminal aesthetic: decision record

Status: **superseded** (owner, 2026-10-31). The terminal look got in the way of reading long conversations (monospace
prose, bracketed buttons, frame labels); the owner chose a calm professional UI instead (`docs/DESIGN.md` → Direction),
keeping the colour schemes and the glyphs that carry information. The record below is kept for history.

Original status: **decided and built** (owner, 2026-10-30). Direction A · Modern TUI is the design of Assembly Line; the classic
calm-professional UI, the `?theme` preview switch and directions B and C were removed. `docs/DESIGN.md` describes the
system as built; this file records why, what was considered, the palette sources and the accessibility evidence.

## 1. Brief
The owner wants the whole UI in an **ASCII / terminal-art aesthetic**. Assembly Line is used all day, mostly for reading
long technical conversations and specs, so "terminal" means the *discipline* of a good terminal app, not a costume:

- **One character grid.** JetBrains Mono (and the Menlo fallback for box-drawing and braille glyphs) has a 0.6em advance,
  so `1ch` is the horizontal unit and columns, trees and gutters line up.
- **Structure from text and rules:** framed panes with numbered titles in the frame, `├─`/`└─` trees, a `❯` prompt,
  `[ bracketed ]` actions, `✓ ● ◐ ○ ✗` status glyphs, a braille spinner (`⠋⠙⠹…`), diff-style `+ − ~` gutters.
- **Keyboard-first selection:** reverse video / the scheme's selection colour with a `▸` cursor, no hover cards or shadows.
- **Colour from real editor schemes,** mapped to semantic roles, so status colours still mean status.

**Avoided:** all-green CRT screens, scanlines, flicker, glow on text, ASCII art as images or `<pre>` blocks that screen
readers spell out, proportional glyphs in aligned columns, decorative ASCII that carries no information.

## 2. Owner decisions (2026-10-30)
| Question | Decision |
|---|---|
| Direction | **A · Modern TUI** (lazygit, btop, Charm): framed panes, box-drawing grammar, JetBrains Mono for UI and chat |
| Documents | **Proportional serif** (IBM Plex Serif) inside terminal-styled frames, headings marked with dimmed `#` |
| Light / dark | **Follow macOS** automatically; Light and Dark can be forced |
| Colour | **Neovim / Omarchy-style schemes, switchable:** Tokyo Night (default), Kanagawa, Catppuccin, each with its official light variant |
| Pane titles | Keep `[1] workspace`, `[2] discussion`, `[3] pane`; **⌥⌘1/2/3** move focus to each pane (⌃1–⌃9 stay project switching) |
| Classic UI | **Replaced entirely**; B and C, the preview switch, Courier Prime and the mock Roadmap/Org chart panels removed |

### Directions considered
| | A · Modern TUI (chosen) | B · Phosphor | C · Paper terminal |
|---|---|---|---|
| References | lazygit, btop, Charm | amber VT220 / 3270 | line printer, `man` pages |
| Face | JetBrains Mono | IBM Plex Mono | Courier Prime |
| Scheme | follows system | dark only | light first |
| Why not | — | long amber sessions tire the eye; amber clashes with "draft" | typewriter face is soft at 12–13px chrome sizes |

C's proportional-document option was adopted into A.

## 3. Colour schemes
Each scheme provides six variants' worth of hex values; `web/tools/palettes.mjs` maps them to semantic tokens and writes
`web/src/styles/palettes.css` (one block per `[data-palette][data-mode]`). Components use the semantic tokens only.

| Scheme | Dark | Light | Source (licence) |
|---|---|---|---|
| **Tokyo Night** (default) | Night | Day | [folke/tokyonight.nvim](https://github.com/folke/tokyonight.nvim), `extras/lua/tokyonight_night.lua` / `_day.lua` (MIT) |
| **Kanagawa** | Wave | Lotus | [rebelot/kanagawa.nvim](https://github.com/rebelot/kanagawa.nvim), `lua/kanagawa/colors.lua` (MIT) |
| **Catppuccin** | Mocha | Latte | [catppuccin/palette](https://github.com/catppuccin/palette), `palette.json` (MIT) |

Night was chosen over Storm for Tokyo Night: its darker background separates the framed panes from the desk more clearly.

### Semantic mapping
| Token | Role | Tokyo Night (Night / Day) | Kanagawa (Wave / Lotus) | Catppuccin (Mocha / Latte) |
|---|---|---|---|---|
| `--desk` | behind the panes | bg_dark / bg_dark | sumiInk0 / lotusWhite4 | crust / crust |
| `--canvas` | pane background | bg / bg | sumiInk3 / lotusWhite3 | base / base |
| `--surface` | code, title bars, wells | Storm's bg_dark `#1F2335` / bg_dark | sumiInk4 / lotusWhite2 | mantle / mantle |
| `--surface-hover`, `--line` | hover, rules | bg_highlight | sumiInk5, sumiInk4 / lotusWhite1 | surface0 |
| `--line-strong`, `--frame` | control borders, pane frames | fg_gutter / fg_gutter | sumiInk6 / lotusViolet1 | surface1 / surface1 and surface2 (frame) |
| `--ink`, `--ink-2`, `--ink-3` | text | fg, fg_dark, dark5 | fujiWhite, oldWhite, springViolet1 / lotusInk1, lotusGray2, lotusGray3 | text, subtext1, overlay2 / text, subtext1, subtext0 |
| `--accent`, `--accent-2`, `--info` | focus, primary, links | blue, magenta, cyan | crystalBlue, oniViolet, springBlue / lotusBlue4, lotusViolet4, lotusTeal3 | mauve, blue, sapphire |
| `--approved`, `--draft`, `--danger` | status | green, yellow, red / red1 | springGreen, carpYellow, waveRed / lotusGreen, lotusYellow2, lotusRed | green, yellow, red |
| `--sel-bg`, `--sel-ink` | selected row, reverse video | bg_visual, fg | waveBlue1 / lotusViolet3, lotusInk2 | surface1 / surface0, text |
| `--syn-*` | code highlighting | the scheme's own Neovim syntax roles (keyword, string, number, function, type, comment, attribute) |
| `--avatar-1…6` | participant colours (slots: blue, teal, violet, yellow, green, orange) | the scheme's blue, teal/aqua, purple, yellow, green, orange; `--avatar-N-name` is the AA text variant |
| `--series-1…4` | usage chart (Claude, ChatGPT, OpenRouter, fake) | orange, green, blue, purple |

Participants keep their stored colour identifiers (the six hex values in `web/src/lib.ts` `PALETTE`); the UI maps each
to its slot in the active scheme (`participantFill` / `participantInk`). A colour outside the six slots is shown as stored.

### Contrast (WCAG 2.x, text on canvas unless noted)
| Variant | ink | ink-2 | ink-3 | ink-3 on surface | accent | approved | draft | danger | selection | text on accent |
|---|---|---|---|---|---|---|---|---|---|---|
| Tokyo Night Night | 10.6 | 8.1 | 5.1 | 4.6 | 6.8 | 9.4 | 8.5 | 6.5 | 7.6 | 6.8 |
| Tokyo Night Day | 9.0 | 6.5 | 5.1 | 4.5 | 5.2 | 5.3 | 5.3 | 5.3 | 6.5 | 5.2 |
| Kanagawa Wave | 11.3 | 8.9 | 5.2 | 4.5 | 5.9 | 7.5 | 9.7 | 5.2 | 8.9 | 5.9 |
| Kanagawa Lotus | 9.1 | 6.6 | 5.1 | 4.5 | 5.2 | 5.5 | 5.3 | 5.3 | 5.7 | 5.2 |
| Catppuccin Mocha | 11.3 | 9.3 | 5.8 | 6.2 | 8.1 | 11.0 | 12.9 | 7.1 | 6.3 | 8.1 |
| Catppuccin Latte | 9.1 | 6.6 | 5.0 | 4.7 | 5.1 | 5.2 | 5.1 | 5.1 | 6.7 | 5.1 |

Every text role is ≥ 4.5:1 on both canvas and surface; syntax colours ≥ 4.5:1 on the code surface; participant name
colours ≥ 4.5:1 on canvas. Avatar initials are held to 3:1 (a graphical identifier; the name is always shown beside it).
Chart series are not text and are backed by a legend and a table view.

### Adjustments (documented, hue kept)
Where an official colour fell short of AA it was shaded by the smallest 4% step that passes: dark variants toward the
scheme's own foreground, light variants toward black (keeping the hue). The official Day and Lotus/Latte palettes put
several accents below 4.5:1 on their own backgrounds (Day's `fg` on `bg` is 4.52 by design), so light variants needed
the most. Run `node web/tools/palettes.mjs` to reproduce.

**Light ink ladder (deviation from upstream, 2026-10-31).** Upstream light text levels sit almost on top of each other
(contrast steps of about 1.05–1.28; Lotus's ink-3 was darker than its ink-2), so dimming did not read in light mode.
The script now derives the three light inks from each scheme's own `fg` hue: ink is shaded toward black to 9:1, then
ink-2 and ink-3 are mixed back toward the canvas to 6.5:1 and 5:1, each still ≥ 4.5:1 on the surface. Tokyo Night Day's
text becomes dark navy (owner decision); blue stays for links. The selected-row text follows ink. Dark variants are
unchanged.

| Variant | ink | ink-2 | ink-3 | steps |
|---|---|---|---|---|
| Tokyo Night Day | #3760BF → #1F366B | #6172B0 → #384C7B | #68709A → #4A5C86 | 1.38 / 1.27 |
| Kanagawa Lotus | #545464 → #3C3C48 | #716E61 → #525156 | #8A8980 → #626160 | 1.38 / 1.27 |
| Catppuccin Latte | #4C4F69 → #3D3F54 | #5C5F77 → #525467 | #6C6F85 → #646677 | 1.39 / 1.31 |

- **Tokyo Night · Night:** ink3: #737AA2 → #828AB3; code comment: #565F89 → #808AB4.
- **Tokyo Night · Day:** ink: #3760BF → #3358B0; ink2: #6172B0 → #4A5786; ink3: #68709A → #535A7B; accent: #2E7DE9 → #215AA8; accent2: #9854F1 → #7440B7; info: #007197 → #006385; approved: #587539 → #4A6230; draft: #8C6C3E → #705632; danger: #C64343 → #9E3636; selection text: #3760BF → #2A4991; code kw: #9854F1 → #7440B7; code str: #587539 → #4A6230; code num: #B15C00 → #8E4A00; code fn: #2E7DE9 → #215AA8; code type: #188092 → #12616F; code comment: #848CB5 → #545A74; code attr: #387068 → #31635C; participant 1 (name): #2E7DE9 → #235FB1; participant 2 (name): #118C74 → #0E705D; participant 3 (name): #9854F1 → #7A43C1; participant 4 (name): #8C6C3E → #7B5F37; participant 5 (name): #587539 → #516C34; participant 6 (name): #B15C00 → #9C5100.
- **Kanagawa · Wave:** ink3: #938AA9 → #968DAA; accent2: #957FB8 → #9E8AB8; danger: #E46876 → #E46C79; code kw: #957FB8 → #9E8AB8; code comment: #727169 → #949283.
- **Kanagawa · Lotus:** ink2: #716E61 → #636155; ink3: #8A8980 → #5E5D57; accent: #4D699B → #47618F; info: #5A7785 → #4C6470; approved: #6F894E → #506338; draft: #836F4A → #6E5D3E; danger: #C84053 → #A83646; code str: #6F894E → #506338; code num: #B35B79 → #8F4961; code fn: #4D699B → #47618F; code type: #597B75 → #47625E; code comment: #8A8980 → #5E5D57; code attr: #836F4A → #6E5D3E; participant 2 (name): #597B75 → #4E6C67; participant 4 (name): #836F4A → #796644; participant 5 (name): #6F894E → #596E3E; participant 6 (name): #C84053 → #B83B4C.
- **Catppuccin · Mocha:** none.
- **Catppuccin · Latte:** ink3: #6C6F85 → #63667A; accent: #8839EF → #8337E5; accent2: #1E66F5 → #1C5EE1; info: #209FB5 → #177282; approved: #40A02B → #2E731F; draft: #DF8E1D → #8F5B13; danger: #D20F39 → #CA0E37; code kw: #8839EF → #8337E5; code str: #40A02B → #2E731F; code num: #FE640B → #AD4407; code fn: #1E66F5 → #1C5EE1; code type: #DF8E1D → #8F5B13; code comment: #7C7F93 → #636676; code attr: #179299 → #116F74; participant 1 (name): #1E66F5 → #1D62EB; participant 2 (name): #179299 → #12757A; participant 4 (name): #DF8E1D → #986114; participant 5 (name): #40A02B → #317A21; participant 6 (name): #E64553 → #C13A46.

## 4. Grammar as built
- **Panes:** three framed windows on the desk with numbered titles in the border; the pane holding focus gets the accent
  frame and title. ⌥⌘1/2/3 (Ctrl+Alt+1/2/3 elsewhere) move focus to a pane, opening it if hidden.
- **Glyphs** are CSS pseudo-elements, so accessible names and roles are unchanged: `◆` brand, `/` search, `├─ └─` tree,
  `● ◐ ○` discussion state, `❯` owner prompt, `## ` headings, `•` bullets, `>` quotes, `─ sql` code titles, `[ ]`
  secondary actions, `▸` active row, `✓` checks, `■` dialog titles, `( )` counts, `@@ added @@` and `+ − ~` gutters,
  `── ` section heads, `▾` disclosure, braille spinner for activity, `▮▮▮▯` cell gauges for meters.
- **Selection:** the scheme's selection colour (`bg_visual`, `waveBlue1`, `surface1`) with a `▸` cursor; primary actions
  are reverse video in the accent.
- **Motion:** only the spinner and short state transitions; `prefers-reduced-motion` freezes the spinner on `⠿`.

## 5. Fonts
- **JetBrains Mono** 400, 400 italic, 700 — interface, chat and code (`@fontsource/jetbrains-mono` 5.3.0, OFL-1.1).
- **IBM Plex Serif** 400, 400 italic, 600 — documents (`@fontsource/ibm-plex-serif` 5.3.0, OFL-1.1).
- Removed: `@fontsource/courier-prime`, `@fontsource/ibm-plex-sans`, `@fontsource/ibm-plex-mono`.
- The latin subsets have no box-drawing or braille glyphs; macOS falls back to Menlo, which has the same 0.6em advance,
  so alignment holds. Bundled locally; the CSP is unchanged and no external request is made (verified by the screenshot run).

## 6. Appearance setting
⋯ menu → **Appearance ▸** (also in the project menu): colour scheme Tokyo Night / Kanagawa / Catppuccin, and mode
System / Light / Dark. Stored in `localStorage` (`al.appearance`, wrapped in try/catch); default Tokyo Night + System.
`web/src/theme.ts` sets `data-palette` / `data-mode` on `<html>` before the first render and follows system changes;
without script the CSS falls back to Tokyo Night following `prefers-color-scheme`.

## 7. Screenshots
`node .tmp/tui-shoot.ts all` (fake dev server, no model calls) writes `.tmp/shots/tui-<scheme>-<mode>-<screen>.png` for
all six variants: chat, chat-bottom, running, doc, doc-menu, history, mode, more, appearance, switcher, participant,
to-picker, mention, shortcuts, tooltip, quick, group-settings, providers, briefing, new-group, project-settings,
confirm, finish, review, knowledge, sources, focus-2, usage, 1100, 820, 820-sidebar, project-b.

## 8. Reference mock-ups for the next features
The roadmap and org chart will be built in this system; these were the agreed shapes.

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


