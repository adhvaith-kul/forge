# Assembly Line design system

**Direction (owner, 2026-11-01): a calm professional tool.** Usability comes first; style serves reading and steering
long conversations and reviewing their output. Every value comes from **one named reference per area, never an
average** (below), and the owner's decisions where the references disagree. Components are our own small set on design
tokens in plain CSS, with no UI library. Earlier directions are history only: the 2026-10-31 Slack/Inter direction is
superseded, and `docs/DESIGN-TERMINAL.md` records the 2026-10-30 terminal direction.

## Brief
- **Subject:** a workspace where one founder runs a software project with AI agents through four stages — Define,
  Design, Plan, Build — and turns their conversations into approved specs, designs, roadmaps and merged code.
- **Audience:** one expert user, many hours a week, on a 13–15" MacBook (1440×900 and 1280×800 matter). Light and dark.
- **Primary job:** read and steer long technical conversations, review what the agents produce, and answer what waits
  for the owner — quickly and with confidence that what is shown is exact.

## Principles (each has a check)
1. **One strong action per page, in one place.** At most one `primary` or `positive` button is visible per page state.
   A stage's approval sits on the output it approves (the output's bar), never in two places. *Check:*
   `npm run check:layout` counts them per page state.
2. **Dimensions come from one named reference per area; never average.** Shell, chat and side panels: Claude Code.
   Documents beside chat: ChatGPT. Diffs and file trees: GitHub. Colour, the conversation map and the merge bar:
   Conductor. Canvas, layers and comments: Figma. Lists, filters and the Inbox: Linear. Badges: VS Code. Every size
   token's comment names its source or states its reason. *Check:* `test/tokens.test.ts`.
3. **One column, two edges.** In a conversation everything shares the column's left and right edges (A1–A7 below).
   *Check:* `npm run check:layout`.
4. **Chrome budget.** At most two 45px bars sit above any pane's content (the page bar plus one pane bar): content starts
   ≤ 90px from the window's top. Filters, status and the stage's action go into those bars, not new rows. *Check:*
   `npm run check:layout`.
5. **One look per job.** View switches are underlined tabs in a bar; filters and modes are grey segmented pills; every
   control in a bar is 28px; every list row is 32px. *Check:* `test/ui-consistency.test.ts`.
6. **Colour is state only.** The interface is neutral; green, amber, red, cyan and sand only say what state something is
   in (Colour roles). One needs-you colour, amber: a plain number, a dot, or a 2px inner edge — never an amber-filled
   box. `◐` means only "in progress". Two exceptions colour icons only, never text: the file icon hues (a fixed hue per
   kind) and the owner's chosen project icon colour (Project icons) — both name a thing, never its state.
7. **Explicit, never guessed** (the owner's hard rule). Counts, statuses and groupings come from explicit server fields
   and fixed rules; the UI never parses free-form model text into structure. Layout changes only at explicit width
   breakpoints and container queries, never by measuring content or guessing intent. Nothing moves on its own: the
   view changes only when the owner asks.
8. **Accessibility floor.** AA (4.5:1) for all text in both modes; 3:1 for every control boundary that identifies the
   control (inputs, checkboxes, radios, switches, the map's ticks, the focus ring); a visible 2px focus ring; everything
   keyboard-reachable; reduced motion respected. *Check:* `web/tools/palettes.mjs` verifies the tokens (`test/palettes.test.ts`).
9. **Navigation rows are rows, not underlined text.** Underline is for links inside prose and explicit link buttons.
10. **Plain, active copy** (`docs/COPY.md`): sentence case, verbs on buttons, errors say what happened and what to do.

## References
| Part | Reference | Exactly what we took |
|---|---|---|
| Shell, sidebar | **Claude Code** (claude.ai/code, measured Nov 2026) | Sidebar 288px (drag 240–400, collapsible), rows 32px, radius 8, inset 8, 14px text, 16px icons; app row at the top; "Usage · Claude 5 h 41%" + ⚙ at the foot. Section order and right-aligned facts: Conductor. |
| Top bar, breadcrumb | **Claude Code / Claude.ai project page** | 45px bar (44 + hairline), 28px controls, 8px insets both ends; `▢ Project ▾ / Stage / Object ▾` (▢ the project's icon), crumb buttons 28px, 14px, padding 0 12, radius 8. |
| Chat | **Claude Code** | Text 15/21; measure 676px; paragraph gap 0.75em; bold 600; inline code a 13px mono chip on 7.5% ink, radius 4 (owner's decision 4). |
| Your messages | **Claude Code**, aligned by **our rule** | At most 85% of the column, padding 12/16, radius 12, on `--surface-hover`; its right edge is the column's edge. |
| Agent messages | **Conductor** | Plain text under a name line: 20px role mark, name 14/500, role and time in ink-3. |
| Message box | **Claude.ai** composer for size and controls, **our rule** for width | Radius 20, padding 12, 32px controls; the text area starts at two lines and grows to twelve; the controls (`+`, To ▾, reply mode ▾ … New topic, `?`, Send) in a row **inside** the box at its bottom (owner, Nov 2026: replaces decision 1's row under the box); attached files as chips at the top of the box; always pinned to the bottom of the column; width = the column (Claude's is 32px wider; rejected). |
| Tool activity | **Claude Code** "Ran 2 commands, read 2 files ▸" | One folded ink-2 line built from explicit tool-label counts. |
| Outputs, documents | **ChatGPT** writing blocks | Chat / split / full view; text 16/26, h1 24/32, h2 20/28, h3 16/24; a 768px column; the full-view box floats at 768. |
| Split share | **Owner's 62%** (ChatGPT measured 68%) | 62% default, 45–75% by drag, chat ≥ 360, output ≥ 420. 68% would leave a 325px text column at 1440. |
| Design board | **Figma** | Canvas a step darker than the panes; a 240px screens list (layers); frame titles above frames; device and zoom at the bar's right end; Notes as a 320px panel (comments; owner's decision 5). |
| Plan roadmap | **Linear** list views + **Claude Code** rows | Tree table, 32px rows; view filters in the output's bar; details in a 320px right panel. |
| Build tickets, diffs | **GitHub** PR + **Conductor**'s merge bar + **Linear**'s stepper | PR tabs 40px with counts; diff rows 24px of 12px mono; sticky 44px file header; file tree 320px with 32px rows; one-line decision bar; `2 / 7 ↑ ↓`. |
| Build agents, CTO | **Linear** list + **Claude Code** right panel | Table rows 32px; a transcript in a 50% reading panel; list panels 320px; the CTO on the rooms' chat component. |
| Inbox | **Linear** Inbox | One list grouped by stage, two-line 56px rows, kind as icon + label, one inline action + Open, J/K/Enter/A; capped at 1280 (GitHub's container). |
| Library | **Claude.ai** project page | Tabs in the bar; a 768 reading column; h1 24. |
| Settings | **ChatGPT / Claude** settings | Tabs in the page bar; a 768 form column; label-left/control-right rows of 48px with hairlines. |
| Usage | **Claude** usage page | Plan cards with meters ("resets in …"); capped at 1280. |
| Palette | **Claude.ai** search dialog, **Linear** ⌘K | A centred bare dialog, one input, 32px rows under fixed sections. |
| Empty states | **ChatGPT** new chat (rooms), **Linear** (lists) | Rooms: a welcome card in the column, starters as chips. Lists: one ink-2 line + one action. |
| Toasts | **Linear / Vercel** | Bottom-right, 16px from the edges, max 360px, stacked. |
| Dialogs | **Claude.ai** | Radius 12, title 16/600, body 14/20, actions right; widths 420/500/760. |
| Colour, map | **Conductor** | The warm-neutral palette, colour = state only; the map's 20px lines every 8px, raised to 3:1 (Conductor's own are ≈ 1.7:1). |
| Badges | **VS Code** | 11/16 micro text. |
| Themes, icons, the roadmap tree | **VS Code** (Settings › Themes, the Explorer) | Colour / file icon / product icon themes; a file icon per thing; indent guides, chevrons, 16px icons with 6px before the name, titles tinted by state like git decorations. |

**Conflicts, resolved:** top bar Claude 45 over Conductor 38; chat type Claude's 15/21 (documents keep ChatGPT's 16/26);
rows Claude's 32 over Conductor's 34; box width = the column (our rule) over Claude's wider box; Claude's nav weight 435
belongs to Anthropic Sans and is not copied (Geist keeps 400/500/600).

## Tokens
`palettes.css` (generated colour) → `tokens.css` (derived tints, type, space, shape, motion, layout) → `base.css` (reset,
type, Markdown, spinner, typing dots) → `web/src/ui/ui.css` (the component set) → `app.css` (the frame and shared
screens) → `shell.css` (page header, split view, chat layout, sidebar, Inbox, Library, palette) → one file per stage body
(`define.css`, `design.css`, `plan.css`, `build.css`, `run.css`, plus `activity.css`). Components use tokens only; a
one-off value carries a comment saying why. Every size token's comment in `tokens.css` names its reference or a stated
reason (`test/tokens.test.ts` fails otherwise).

### Grid
| Line | Value | Token | Source |
|---|---|---|---|
| Sidebar | 288 default; drag 240–400; collapsible (remembered) | `--sidebar-w` | Claude Code |
| Sidebar row inset / padding | 8 / 12 | — | Claude Code |
| Bars (page, output, side panel) | 45 incl. hairline; contents 28; inset 8 left and 8 right | `--bar-h`, `--row` | Claude Code |
| Pane gutter | 16 (8 below 900px) | `--gutter` | Claude Code's panel inset; px because `ch` changes with the font size |
| Chat column | `min(676, pane − 16 − rail)` | `--measure` | Claude Code's text measure |
| Map rail | 28 | `--cm-w` | Conductor |
| Output split | 62% (45–75%), chat ≥ 360, output ≥ 420; split from a 1180px window | — | Owner |
| Document column | 768 centred; 16px gutters when narrower | `--doc-w` | ChatGPT |
| List panels (details, decisions, notes), list columns (tickets, file tree) | 320 (Design's screens list 240) | `--panel-w` | Claude Code right panel / GitHub tree / Figma layers |
| Reading panels (transcripts, the Run sheet) | 50%, 360–760 | — | stated: transcripts need a measure |
| Page caps | lists and tables 1280; reading and forms 768; the `.page` frame 1440 | `--page-w`, `--doc-w`, `--page-max` | GitHub container / ChatGPT column |
| Breakpoints | ≥ 1180 full sidebar; 900–1179 rail; < 900 overlay | `layout.ts` | stated |

**Layout per window width** (sidebar 288; chat column = pane − 16 − 28 when narrow):

| Window | Page | Chat view: column | Split: chat pane / column / output |
|---|---|---|---|
| 1920 | 1632 | 676, centred | 620 / 576 / 1012 |
| 1440 | 1152 | 676, centred | 438 / 394 / 714 |
| 1280 | 992 | 676, centred | 377 / 333 / 615 |

### Type (Geist; Geist Mono for code)
| Role | Size / line | Weight | Token | Source |
|---|---|---|---|---|
| Micro (badges, stage numbers) | 11 / 16 | 500 | `--text-micro` | VS Code |
| Small (meta, hints, section labels) | 13 / 18 | 400 | `--text-small` | Claude Code section labels |
| UI (controls, lists, breadcrumb) | 14 / 20 | 400; names and buttons 500 | `--text-ui`, `--text-crumb` | Claude Code |
| Dialog and sheet titles | 16 / 24 | 600 | `--text-title` | Claude.ai |
| Chat | 15 / 21; paragraph gap 0.75em | 400; bold 600 | `--text-chat` | Claude Code |
| Inline code in chat | 13 on a chip | 400 | `--code-chip`, `--r-code` | Claude Code |
| Document body | 16 / 26 (15 / 24 in an output under 600px) | 400 | `--text-doc`, `--text-doc-pane` | ChatGPT |
| Doc h1 / h2 / h3 | 24/32 · 20/28 · 16/24 | 600 | `--text-h1…h3` | ChatGPT |
| Object title (ticket, roadmap item) | 20 / 28 | 600 | `--text-object` | = ChatGPT's h2 |
| Code block / diff | 13 / 20 · 12 in 24px rows | 400 | `--text-code`, `--text-code-sm`, `--diff-row` | — / GitHub |

- **Geist** (variable; 400, 500 buttons and names, 600 titles and emphasis) for the interface, chat and documents
  (`--font-ui`; `--font-doc` is `var(--font-ui)`). **Geist Mono** for code, ids, versions and columns of figures
  (`--font-mono`), whatever interface font is chosen; ligatures and contextual alternates off in code (`--ff-code`).
  Both are bundled (`@fontsource-variable/*`, imported in `main.tsx`); no network fetch; `font-synthesis: none`.
- **Settings › Appearance offers one font choice** (`fonts.ts`, `theme.ts`): Geist (default), Inter, several monospace
  fonts (loaded only when chosen, `fontLoaders.ts`), or a font installed on the Mac, used only after a check by
  measuring, never matched to a similar font. Text size, line spacing and density are owner settings (`--fs`, `--ls`,
  `--dn`). Settings saved with the old `palette` or `docFont` keys still load; the keys are dropped on read.
- **Sentence case everywhere:** no all-caps labels or tracked-out eyebrows. Tabular figures only for counters, badges,
  versions and number columns. Inline code in documents is scaled (`--code-inline-doc`, .9em).
- **Prose** (`ui/Display.tsx` `Prose`) wraps every reading region: line height `--lh-prose`, one `--s-prose` (0.75em) gap
  between blocks, none between items of one list, measure `--measure`. Headings drop the literal `##`. `InlineMarkdown`
  renders one line of an agent's Markdown (a question used as a title), inline elements only.

### Sizes, radii, icons
- **Rows:** 32 for nav, lists, tables, menus and the palette (`--row-lg`, `--row-nav`); 24 for diffs (`--diff-row`); 56
  for the Inbox's two-line rows.
- **Controls:** 28 in bars (`--row`); 32 inside the message box (`--box-ctl`, Claude.ai's composer: `+`, To, the reply
  mode, help and the Send square); 24 inside rows, cards and chips (`--row-sm`).
- **Radii:** 8 controls and rows (`--r-control`, Claude Code) · 12 cards, framed lists, side panes, sheets, dialogs and
  your messages (`--r-card`, `--r-msg`, Claude.ai) · 20 the message box (`--r-box`, Claude.ai's composer) · 4 code chips
  (`--r-code`) · 4 checkboxes (`--r-check`; 8 on a 15px square read as a radio) · 5 role marks (`--r-mark`) · badges are pills.
- **Space:** a 4px base (`--s-1 … --s-8`); small fixed spacings are named (`--py-N`, `--px-N`, `--gx-N`, `--sx-N`) so
  Compact density can snap them. Between sections one row (`--s-4`); at the end of a scroll area two (`--s-8`).
- **Depth:** one hairline separates regions; shadows only on floating layers (dialogs, sheets, the overlay side panel,
  the message box floating in full view, the message toolbar); menus carry a thin desk-coloured ring. No desk gaps: the
  sidebar and the page meet at one hairline; overlays keep `--gap-pane` (6px) from the window edge.
- **Density** (Settings › Appearance): Comfortable (default) or Compact — every line height one row (`--row-line`),
  whole-`ch` horizontal spacing, square corners (`--r-control`, `--r-card`, `--r-check` 0), no spacing step ever zero; text keeps its
  sizes (`test/ui-consistency.test.ts`).
- **Icons:** 16 in rows and bars, 14 in 24px buttons and chips, 12 in micro. Two kinds, like VS Code's (see Themes):
  - **Product icons** — the interface (`Icon`, `ui/Icon.tsx`; tables in `ui/icons.ts`): call sites name a role ("inbox",
    "send", "expand") and the product icon theme draws it — **Lucide** (`lucide-react` 1.59.0, ISC, 1.75 stroke; the
    default) or **Codicons** (VS Code's own, `@vscode/codicons` 0.0.46-24: icons CC BY 4.0, code MIT; filled 16px
    glyphs). `CODICON` maps every role to a Codicon by hand; the roles Codicons has no icon for (tablet, cto, subagent,
    heading, writer) are listed in `CODICON_FALLBACK` and keep Lucide — never a near match. `web/tools/codicons.mjs`
    copies exactly the mapped Codicons' paths into `ui/codiconPaths.ts` (≈ 50 KB; the package's sprite misses icons).
    Every chevron drawn from the `--chevron` mask (twisties, selects, "more") follows the theme too (`tokens.css`).
    Decorative unless given a `label`; an unknown name draws an empty square of the same size.
  - **File icons** — the project's things (`FileIcon`, `ui/FileIcon.tsx`; the one table is `fileIcons.ts`): one Lucide
    glyph and one hue per kind, chosen by a fixed rule from an explicit field (below). Role marks stay the agents' own
    marks (Lucide) under every theme.
  - **Project icons** — each project's own icon (`ProjectMark`, `ui/ProjectMark.tsx`; the lists are
    `web/src/projectIcons.ts`), chosen by the owner (see Project icons). Like role marks, they stay Lucide under every
    product icon theme and every file icon theme: they are the owner's choice, not interface chrome.
  Where icons were added: Plan's tree (every row), Build's ticket list (the ticket's kind), the Library (documents by
  kind, knowledge by kind, sources by type, repositories), the sidebar's past chapters, a message's change chips (the
  document's kind; screens), the document switcher in an output's bar, the palette's rows (chapters, documents, screens,
  roadmap items, tickets), the Inbox's kinds (as before). Not on buttons with words, headings or meta lines (noise).

### Themes (Settings › Themes, VS Code's)
Three choices, saved with the appearance (`PATCH /settings/appearance`, validated against explicit lists in
`server/core/appSettings.ts`, audited; settings saved before the themes existed load with the defaults), applied at once
as attributes on `<html>` (`theme.ts`):
| Theme | Choices | How |
|---|---|---|
| Colour theme (`mode`) | System (default), Light, Dark | `data-mode` → a block of `palettes.css` |
| File icon theme (`fileIcons`) | **Assembly Line** (default): each kind in its hue, in the spirit of VS Code's Seti · **Minimal**: the same glyphs in ink-2, so only status carries colour | `data-file-icons`; CSS only |
| Product icon theme (`productIcons`) | **Lucide** (default) · **Codicons** | `data-product-icons`; `Icon` reads the theme |

**File icons by kind** (`FILE_ICONS`; `test/icons.test.ts` checks every value of every field is covered):
| Thing | Field → kind | Glyph · hue |
|---|---|---|
| Roadmap phase, feature, subfeature | `level` ≠ step → folder; open while its children show | Folder / FolderOpen · slate |
| Roadmap step | `hasUi` → UI; else `needsTechDesign` → code; else task | AppWindow · purple / FileCode · orange / File · blue |
| Document | `kind`: spec / design / tech / other (anything else = other) | FileText · blue / FilePen · purple / FileCode · orange / File · slate |
| Mockup screen | — | AppWindow · purple |
| Chapter | — | BookMarked · teal |
| Ticket | `kind` docs → docs; a step ticket takes its roadmap step's kind (by `roadmapItemId`), else the ticket icon | BookText · blue / GitPullRequestArrow · teal |
| Knowledge | `kind`: objective, requirement, constraint, decision, rejected, question, disagreement, discovery, status | Target, ListChecks, Lock, Signpost, Ban, MessageCircleQuestion, Swords, Lightbulb, Activity |
| Source | `mime` (the server's exact types): PDF, Word, Markdown, text; any other = file; repositories | FileScan · pink, FileType · blue, FileDown · teal, FileText · slate, File · slate; FolderGit2 · orange |

**File icon hues** (`--fi-slate`, `--fi-blue`, `--fi-teal`, `--fi-purple`, `--fi-pink`, `--fi-orange`): generated in
`palettes.mjs` for dark and light and checked ≥ 3:1 (graphics, WCAG 1.4.11) against the canvas, sidebar, surface, hover
and the selection grey (lowest 5.7:1 dark, 3.8:1 light; none needed shading). They colour icons only, never text, and stay
clear of the state colours — no green, amber or red — so "colour is state" still holds for every word, dot and fill.

### Project icons (ChatGPT's project icon)
Each project has an **icon** and a **colour** the owner picks, the way ChatGPT projects do. Both are explicit fields
(`projects.icon`, `projects.color`, migration 30), validated by the server against fixed lists
(`server/core/project-icons.ts`, mirrored in `web/src/projectIcons.ts`; `test/project-icons.test.ts` keeps them equal):
anything else is a 400. **The default is always a folder in neutral** — new projects and every project that existed
before migration 30 — and nothing is ever chosen from the project's name or contents.
- **Icons** (40 Lucide glyphs, in this order, the picker's 8 × 5 grid): folder, briefcase, rocket, code, terminal,
  database, globe, smartphone · book, graduation-cap, lightbulb, flask, chart, target, flag, calendar · message, users,
  heart, star, sparkles, zap, shield, lock · home, building, shopping-cart, wallet, utensils, coffee, leaf, sun · music,
  camera, film, palette, pen, gamepad, dumbbell, plane. Drawn at a 1.75 stroke like the other icons, **always Lucide**
  (the Codicons product icon theme does not redraw them, as with role marks): the glyph is the owner's choice, not chrome.
- **Colours** (8, one row of the grid): **neutral** (`--ink-2`, the default), blue, indigo, teal, purple, pink, orange,
  brown (`--proj-<colour>`). The hues are generated in `palettes.mjs` for dark and light and checked ≥ 3:1 (graphics,
  WCAG 1.4.11) against the canvas, sidebar, surface, hover and the selection grey (lowest 5.6:1 dark, 3.8:1 light; none
  needed shading); `test/project-icons.test.ts` recomputes the contrast from `palettes.css`. Like the file hues they
  stay clear of the state colours (no green, amber or red), so a project never looks approved, waiting or failed.
- **Colour fills the icon only, never text** (the name stays ink). This is a user-chosen exception to "colour is state
  only" (Principle 6), like the coloured file icons: it says which project, never what state it is in. The file icon
  theme's Minimal setting does not grey it out — the owner chose it.
- **Where it shows** (`ProjectMark`, 16px; 14px beside a 13px setting label): the breadcrumb's project segment (it
  replaces the `◆` that was there; below a 900px page width the icon stays and the name and chevron hide), the project
  switcher's rows and its Archived projects rows (the leading slot), the command palette's project rows (its 16px
  leading slot; the working spinner moves after the name), Settings › Budgets and Usage › Work budgets (each project's
  row label), and Usage's per-project table rows. The sidebar's `◆ Assembly Line` is the app's mark and stays.
- **Picker** (`ProjectIconPicker`): a 28px button framed like an input (`--control-border`, radius 8, the current icon
  centred) at the left edge of the Name field — in New project and in Project settings (`Field leading`; the label names
  the input by id, so it never activates the button). It opens a popover (`Popover kind="dialog"`, 8px padding) with
  the colour row (16px swatches) above a hairline and the icon grid, every cell 32px with 4px gaps; the icons preview the
  chosen colour. The chosen colour and icon sit on the selection grey with a 3:1 inner ring. Keyboard: each group is a
  radiogroup with one tab stop (its chosen item); ← → move along the row (wrapping), ↑ ↓ by a row, Home End to the ends,
  Enter or Space chooses (the popover stays open so both can be set), Tab moves between the two groups, Esc closes and
  returns focus to the button. Every cell has its name as its label and tooltip; the 2px focus ring; no motion beyond
  `--t-fast` (0 with reduced motion). The choice is saved with the dialog's Create project or Save.

### Colour
One warm-neutral palette (Conductor's) in a dark and a light mode (Settings › Themes › Colour theme: System, Light or Dark).
Dark is a warm near-black canvas (`#13110F`) with the sidebar a step lighter and raised boxes lighter again; light is a
white canvas with an off-white sidebar (`#FBFBFA`) and surfaces a step darker (saturated fills, so tints read as amber,
green and red on white). `web/tools/palettes.mjs` generates `palettes.css` and verifies: AA (4.5:1) for every text role
on canvas, sidebar, surface and hover (status words also on their own tint); 3:1 for `--control-border` and `--map-line`;
the role-mark tint; shading a colour that falls short in 2% steps and printing the change. Ink ≈ 16:1 in both modes,
ink-2 8.2 / 6.6, ink-3 5.6 / 5.2 (dark / light). Regenerate with `node web/tools/palettes.mjs`; never edit
`palettes.css` by hand.

| Token | Use |
|---|---|
| `--canvas` | the page and every pane's background |
| `--sidebar` | the sidebar |
| `--desk` | equals `--canvas` (no gaps between panes); the design board's canvas and the scrim mix |
| `--surface`, `--surface-hover` | wells, code blocks, secondary buttons; hover; the message box and your messages (`--surface-hover`: `--surface` was only 1.13:1 against the canvas) |
| `--sel-bg`, `--sel-ink` | the selected row, tab or segment (a neutral grey); secondary text on it reads at ink-2 (ink-3 there is 4.3–4.4:1) |
| `--line`, `--line-strong`, `--frame` | hairlines inside panes; text buttons' borders and the sidebar edge; dialog, menu and focused-box frames |
| `--control-border` | the boundary of inputs, checkboxes, radios, switches, steppers and select triggers: 3:1 against canvas and surface (generated; owner's decision 6). Text buttons keep the quiet border: their label identifies them |
| `--map-line` | the conversation map's ticks: 3:1 against the canvas (generated) |
| `--ink`, `--ink-2`, `--ink-3` | what you read; what explains it (hints, labels); machine facts that support but never lead (hashes, times, counters, section labels) |
| `--accent` | warm sand: the focus ring, the caret, the current tab's rule, work in progress. Never links, never the primary button |
| `--primary`, `--primary-ink` | the neutral primary button and Send: ink fill, canvas text |
| `--info` | unseen or changed since you looked |
| `--approved`, `--draft`, `--danger` | done or approved; needs you (amber); failed or destructive |
| `--approved-fill`, `--draft-fill`, `--danger-fill`, `--info-fill`, `--tint-pct` | the hues tints are mixed from, and how much (14% dark, 12% light) |
| `--syn-*` | code highlighting |
| `--avatar-1…6`, `--avatar-N-name` | participant colours and their AA text variant |
| `--fi-<hue>` | file icon hues (Themes) |
| `--proj-<colour>` | project icon colours (Project icons): icons only, ≥ 3:1 on every row background |
| `--mark-pct` | how much of a participant's colour tints its role mark (17% dark, 14% light) |
| `--series-1…4` | usage charts: Claude, ChatGPT, OpenRouter, fake |

**Derived** (`tokens.css`): `--approved-tint`, `--draft-tint`, `--info-tint`, `--danger-tint` mix the matching fill
into the canvas by `--tint-pct`. `--accent-tint` is the selection grey, so a pressed or chosen control is neutral.
`--msg-owner` (your messages) is the hover surface; `--msg-hover` a 3% ink wash; `--code-chip` a 7.5% ink chip;
`--scrim` the desk at 72%. Participant colours appear only on names, role marks and the To: chip's dots.

### Participants: role marks
An agent is told apart by three things that agree: its **colour**, its **role mark** and its **name** (in the colour's
AA text variant). The role mark (`RoleMark`, `ui/Display.tsx`) is a rounded square (`--r-mark`, 5px) tinted with the
participant's colour (`--mark-pct` of its fill mixed into `--canvas`) holding the **Lucide icon of its role** drawn in
the participant's name colour, or its **initials** (semibold, ≥ 10px, the name colour with 15% ink) when it has no icon.
- **The icon is an explicit field**, `participants.icon`: one of a fixed list (`server/core/role-icons.ts`, mirrored in
  `web/src/roleIcons.ts`; a test keeps them equal) or null. It is never derived from the role title. New rooms set it for
  their built-in members (PM `pm`, Tech Lead `tech-lead`, Designer `designer`), the role presets name theirs, the CTO is
  `cto`, and the owner picks it in Chat settings → Agents (`RoleIconPicker`: the marks in a grid of radios, plus
  Initials). Migration 21 backfilled existing rows by exact built-in role title only.
- **Icons** (`ROLE_GLYPHS`, `ui/Icon.tsx`): pm ClipboardList · tech-lead CodeXml · designer PenTool · cto Compass ·
  engineer Wrench · reviewer Eye · qa FlaskConical · security ShieldCheck · writer PenLine · researcher BookOpen ·
  analyst ChartLine · generic Bot (the org chart's glyphs where a role appears in both).
- **Sizes:** 20px inline before the name in a message's name line (no avatar column), in the room header's stack (no
  overlap, a 4px gap, at most four then "+n"), the agents menu, the Welcome card, @-suggestions and recipient lists and
  the settings legends; 24px in an agent's popover head and the picker. Never smaller than 18px. The message box's To:
  chip uses an 8px dot in the colour (`ParticipantDot`) beside the name instead.
- **Contrast** (palette slots, both modes): the icon on its tint is ≥ 6.2:1 dark and ≥ 4.3:1 light (graphics need 3:1);
  initials are ≥ 7.0:1 dark and ≥ 5.1:1 light (text needs 4.5:1).

**Links** are ink with a thin underline at reduced strength that firms up on hover (`.md a` in `base.css`,
`.link-inline` in `ui.css`); a `title` link underlines on hover.

### Colour roles
| Hue | Means | Examples |
|---|---|---|
| amber `--draft` | **needs you**: something waits for the owner | "to you" counts, a merge to approve, a question, an unapproved draft or screen, a chapter to confirm, a limit warning |
| cyan `--info` | **unseen or changed** since you looked | Plan's changed-row dot, changed sections in the spec outline, `~` changed blocks in a diff |
| sand `--accent` | focus, the caret, the current tab; **work in progress** | spinners, typing dots, running agents (Plan's roadmap marks In progress / In review in `--info`, VS Code's decoration colour for a changed file) |
| green `--approved` | done, approved, merged; the one "this is ready" button | Approve v4, Approve and merge |
| red `--danger` | failed, refused, destructive | |

How amber shows: as a plain number (`.nav-count`, `.seg-count`, the sidebar's stage count), an amber dot (`Status`),
an amber badge on a `Tabs` tab (`.tab-count`), or a 2px amber inner edge on a box that waits (an open CTO question
`.decision-card.is-open`, a waiting org-chart box `.chart-box.tone-attention`; merge reasons carry a 2px amber left
rule). A ticket's decision bar `.tv-decide` is Conductor's status bar: one line per thing that waits, each led by an amber
dot (red for a failure). The Inbox's kind labels are ink-3, not amber. `<mark>` (search hits) keeps the amber tint
by convention. An unseen change is a cyan dot, never a count. `test/stages.test.ts` pins the sidebar stage tones.

### Dimming: three ink levels
- `--ink`: what you read — titles, names, message and document text, item names in lists, links.
- `--ink-2`: what explains it — hints, labels, captions.
- `--ink-3`: machine facts that support but never lead — commit hashes, diff stats, times, attempt/output counters,
  section labels. Use `MetaLine tone="meta"` for such a run; a commit hash is always `CommitHash` (7 characters, full
  hash in the tooltip, click to copy).

## States
- **Hover:** `--surface-hover`. **Selected:** `--sel-bg`. **Disabled:** 45% opacity, no hover.
- **Focus:** a 2px sand ring 1px off the control (`--focus-ring`, `:focus-visible` only; WCAG 2.2 focus appearance) on
  every control; rows (`RowButton`) draw it 2px inside, since they sit flush in clipped lists, and focused rows in Plan's
  table get a 2px inset ring. Panes get no frame.

## Alignment (A1–A7)
One column, two edges. The rules exist because of a real bug: the message box once sat 9px right of the text and 17px
wider in split, and Claude Code itself has three different right edges (text, your bubbles, box).
- **A1 — one box sets the column.** Each conversation pane has one column box (`.conv-col`, inside the scroll area).
  Messages, your messages, cards, notices, the activity line, the confirm bar and the message box take their width from
  it; no child sets its own `max-width` or side margin. Replies' left edge = the box's left edge; your messages' right
  edge = the box's right edge = the column's right edge.
- **A2 — the message box lives in the scroll area.** The activity line and the composer are the column's sticky footer
  (`.conv-foot`, `position: sticky; bottom: 0`), so they share the scroller's content box: a classic scrollbar narrows
  everything at once and can never shift the box against the text.
- **A3 — nothing overflows the column.** The composer is a container; the controls row inside the box stays one line
  at every width (`check:layout` measures it in every view): the names take at most 12ch (then …; the picker lists them
  all), and the row folds at fixed widths in a fixed order — < 460px the reply mode keeps only its icon; < 420px help
  hides; < 280px the names become a count ("To: 2 ▾"). Notice bars wrap their text and move their buttons under it.
- **A4 — the full-view box matches what is under it.** In full view the floating box takes the document's column:
  `min(768, pane − 32)`, centred (`--doc-w`); the chat and the document scroll areas reserve the same stable scrollbar
  gutter, and each output's scroll area ends with the box's height plus 32px (`--cl-foot`) so its last lines scroll clear.
  With a document's Notes panel beside it, the column is centred in what the 320px panel leaves. In a short window
  (≤ 520px tall, e.g. 200% zoom) the idle box — nothing typed or attached, not focused — folds to one line (a one-line
  text area, no controls row) and opens on focus.
- **A5 — the map's rail never pushes the column off-centre when there is room.** One container query on `.chat-area`:
  when the pane is ≥ 780px (676 + 2 × 16 + 2 × 28, plus 16 for a classic scrollbar), the column is centred and the rail
  sits a 16px gutter to its right; narrower, the column starts at the 16px gutter and ends where the rail begins (16px
  from the edge without a map).
- **A6 — px, not ch.** Shared geometry is px only, in registered `<length>` properties computed once on `<body>`
  (`@property --gutter`, `--measure`; the org chart's `--box-w`, `--cell-w`); `ch` written in a rule resolves against that
  element's own font size.
- **A7 — automated geometry check.** `npm run check:layout` (`scripts/check-layout.mjs`) rebuilds `web/dist`, starts the
  offline playground on a spare port and measures with headless Chrome over CDP at 1280/1440/1920 × chat/split/full view
  × dark/light, with overlay (0px) and forced classic (15px) scrollbars, in Define, Design (both views), Plan (both views)
  and the CTO, plus Build. It asserts, to ≤ 0.5px:
  - the messages, the activity line and the box share the column's edges; replies' left = box left; your messages'
    right = box right = column right; the controls row (and Send at its end) is inside the box, under the text;
  - the box is pinned: its bottom is the composer's bottom padding above the conversation pane's bottom, in chat, split
    and full view, with messages and in an empty chapter (where the starters sit above the box);
  - two attached files (dropped on the box, uploaded to the playground's Sources) in chat, split and full view: both
    chips inside the box above its controls, the box still pinned and on the column's edges;
  - the conversation's content starts ≤ 90px from the top; the map's rail never overlaps the column (and sits 16px from
    a centred one); full view's box = the document's column;
  - outputs (split and full view): content starts ≤ 90px from the top (the chrome budget) and the output's bar is one
    45px row whose parts all fit inside it;
  - at most one visible primary or positive button per page state; in chat view the output is closed and the header
    shows its status chip; toasts sit 16px above the message box;
  - the page header (every page measured): no two of its parts overlap, and the breadcrumb's project and page segments
    are whole (only the object truncates);
  - an empty chapter (Define's chapter closed through the API) in chat, split and full view: the message box ends at the
    pane's bottom, as with messages — nothing hidden under it;
  - Build: the ticket list 320px, its filter bar 45px, the ticket's tabs 40px, the decision bar's merge line one 44px
    line inside the ticket's edge; diff rows 24px of 12px mono, file headers 44px and sticky, the file tree only where the
    ticket is ≥ 960px wide; Agents rows and the sticky header 32px, the table ≤ 1280px, the transcript a 50% reading
    panel (360–760), the CTO's Decisions · Notes a 320px panel with 32px rows, panel heads 45px with 28px controls; the
    header with a ticket open, without and with a run of the product in progress (a real process started in the
    playground), at each width.

  `SHOTS=<dir>` saves a screenshot per case; `SKIP_BUILD=1` measures the existing build. It currently passes 219 cases.

## Other checks
- `test/tokens.test.ts`: every size token names its source; the §3.7 names are in use and the old ones gone.
- `test/css-classes.test.ts`: every class a component sets is styled somewhere (or listed as a JavaScript hook with its
  reason), and every class a stylesheet styles is set by some component (no dead rules; highlight.js classes excepted).
- `test/ui-consistency.test.ts`: screens reuse `web/src/ui` (no hand-written buttons, cards, meters or inline styles;
  exceptions carry a `ui-allow:` comment); chat boxes take Claude Code's numbers and the column's edges; the CTO uses the
  rooms' chat component; Compact density has no zero spacing step; no guessed `100vh − Npx` heights.
- `test/spacing.test.ts`: no raw pixel margins, paddings or gaps outside the token file.
- `test/palettes.test.ts`: `palettes.css` is exactly what `palettes.mjs` generates; every block has the mark tint, the
  3:1 control border and the map line; controls draw their boundary in `--control-border`.
- `test/project-icons.test.ts`: the server and web lists agree, migration 30 makes every existing project a folder in
  neutral, the API refuses any other icon or colour (POST and PATCH), every `--proj-*` colour is ≥ 3:1 on every row
  background in every palette block, and every place that lists a project draws its icon.
- `test/icons.test.ts`: every product icon role has a Codicon or an explicit fallback, every Codicon exists and
  `codiconPaths.ts` is what the generator writes; every file icon kind has a glyph and a generated hue; every value of
  each explicit field maps to a kind; the theme lists agree between the server and the web; Settings has the Themes tab.

## Layout and responsive rules
```
┌ sidebar ─────────┬ page ─────────────────────────────────────────────────────────────────┐
│ ◆ Assembly Line ⌕◧│ ▢ Project ▾ / Stage / Chapter n ▾  meta   activity controls ▶ Run ⋯ │
│ Inbox · Search   ├────────────────────────────┬──────────────────────────────────────────┤
│ Library          │ the conversation           │ output bar: Screens  Document  … [Approve] ⤢ ✕ │
│ Stages  1–4      │                            │ the output (≈ 62%, resizable)            │
│ Past chapters    │ ╭ message box ─────── [↑] ╮ │                                          │
│ Usage         ⚙  │ ╰─────────────────────────╯ │                                          │
│                  │  To: PM ▾ · mode        ?   │                                          │
└──────────────────┴────────────────────────────┴──────────────────────────────────────────┘
```
Explicit window-width breakpoints; nothing is measured to decide a layout. The sidebar follows `web/src/layout.ts`
(`sidebarMode`); a room's output follows `ui/ChatLayout.tsx` (`CHAT_SPLIT.splitAt`), Build's side panel
`ui/SplitView.tsx` (`SPLIT_VIEW.dockAt`).

| Window | Sidebar | A room's output (ChatLayout) | Build's side panel (SplitView) |
|---|---|---|---|
| ≥ 1180px | 288px (drag 240–400); collapsible | chat, split or full view; split 45–75% (chat ≥ 360px, output ≥ 420px) | docked right: a reading panel 50% within 360–760px (the main area keeps ≥ 480px), or a 320px list panel; can be hidden |
| 900–1179px | 44px rail with stage numbers and needs-you dots (expands on hover or focus); collapsible | split shows as full view | overlay from the right (up to 480px) with a scrim, closed by default |
| < 900px | overlay (the page header shows a sidebar button) | as above | overlay |

The sidebar's width and collapsed state are one remembered preference (`al.sidebar`, `layout.ts parseSidebar`: whole px
clamped to 240–400, anything malformed → 288 and shown). Collapse (the app row's button or ⌘B) removes the sidebar column
in the full and rail modes; the page header then shows a sidebar button first. The overlay (< 900px) is closed until
opened; while open it is modal like a dialog (`Sidebar.tsx useOverlayFocus`): focus moves to its first row (Inbox), Tab
stays inside it, and Esc closes it and returns focus to the header's Show sidebar button. Esc closes an overlay. ⌥⌘1/2/3 focus the sidebar, the page and the right pane.

## Components (`web/src/ui/`)
One look per role, everywhere, enforced in code: screens reuse `web/src/ui` and never hand-write a `<button>`, a card,
a meter or an inline style (`test/ui-consistency.test.ts`; an exception carries a `ui-allow:` comment). A class used only
by JavaScript goes in `CLASS_HOOKS` (`test/css-classes.test.ts`) with its reason. If a screen needs something not listed
here, add it to `web/src/ui` and here first.

| Job | Component |
|---|---|
| An action | `Button` (`primary` / `positive` / `secondary` / `danger` / `more`; `sm` / `md`; `pressed`, `loading`), `IconButton` (tooltip = label) |
| Navigation | `LinkButton`: `inline` (underlined ink: links in prose, explicit link buttons), `row` (an item's name in a list, table or tree: ink, hover background, no underline), `title` (strong, underlined on hover), `block` (a quote, callout or chip with its own class); `wrap` to wrap with a sentence |
| A row in a list or tree | `RowButton` (`selected`, `current`, `expanded`) |
| A header or toolbar trigger | `Chip` (`inverse` for the "new messages" pill) |
| One choice among cards or compact rows | `OptionCard` (role=radio; `compact`) |
| Fields | `Field` (label, input, hint, error), `Checkbox`, `Switch`, `RadioGroup` (native radios drawn as a ring with a filled centre), `Segmented`, `Stepper`, `Select`, `MultiSelect`, `ComboboxPopup` |
| A view switch or filter | `Segmented`: borderless text options, the chosen one on `--sel-bg` (`ui.css .segmented`) — a filter or mode; in a bar (`PageHeader`, an output's bar) drawn as underlined tabs — a view. A count after an option is `.seg-count`, a plain amber number |
| Tabs | `Tabs` (selected on `--sel-bg`; counts as amber badges, unseen as a cyan dot) |
| A section heading | `SectionHeader` (title, count as a neutral badge, meta, actions); `.subhead` inside a section |
| A framed block | `Card` (title, `sub`, footer) in a `CardRow` |
| A status | `Status` (`draft`, `review`, `approved`, `error`, `neutral`, `progress`; see Status) |
| An agent's or ticket's state | `StateGlyph` (`st-<state>`; `claude` for Claude's star) |
| A table whose rows nest | `TreeTable` |
| An org-chart node / lanes | `ChartBox` (30ch × 3 lines, `tone`), `LaneGrid` |
| Details beside a view | `SidePane` + `useSidePane` |
| A ticket's progress | `PhasePipeline` (work › checks › review › merge) |
| A gauge | `Meter` (`value`, `tone`, `size="sm"`): a solid rounded bar on a quiet track, a tick at the right end marking the limit |
| A chart colour | `SeriesSwatch` |
| A kind label | `Tag` (`warn`, `accent`, `info`) |
| A participant | `RoleMark` (role icon or initials; see Participants: role marks), `ParticipantName`, `ParticipantDot` (the To: chip), `RoleIconPicker` |
| A count | `.count-badge` / `.section-h-count` (neutral pill); `.nav-count`, `.seg-count` (plain amber number: "to you"); `.tab-count` (amber badge) |
| Facts on one line | `MetaLine` (`tone="meta"` for machine facts), `CommitHash` |
| Folding | `Twisty` (one chevron for everything that folds), `Collapsible` ("Show n more lines"), `HelpToggle` / `HelpPanel` / `HelpDisclosure` ("How to read this"; no legend is always on) |
| Empty or failed content | `EmptyState` (`inline`, `error`), `Banner` (`warn`, `danger`, `info`) |
| Dialogs | `Dialog` (and the sheet form), `confirmAction({ title, body, confirmLabel, danger })` |
| A question to the owner | `DecisionCard` (the card) and `DecisionForm` (the same form without the card), `components/DecisionCard.tsx`; `useBlockAnswer` (`components/BlockAnswer.tsx`) adds a blocked item's four resolutions |
| A setting | `SettingRow` (`ui/Display.tsx`): label and hint left, control right, 48px |
| Overlays | `Menu`, `Popover`, `Submenu`, `Listbox`, `TooltipLayer` |
| The page frame | `PageHeader`, `HeaderActivity`, `ChatLayout`, `OutputBar`, `OutputChip`, `SplitView` (see Shell) |
| An icon | `Icon` (a role name; see Icons) |

### Buttons by role
| Role | Look | Use for | Examples |
|---|---|---|---|
| `primary` | ink fill, canvas text (`--primary`) | the one main action of a page, card or dialog | Save · Answer · Send answer · Mark Ready · Create project |
| `positive` | green fill, white text (`.btn-positive`) | the one "this is ready" action | Approve v4 (Define) · Approve design… (Design) · Approve and merge / Approve merge (Build) |
| `secondary` (default) | outlined on `--surface`; `pressed` for toggles (selection grey, sand border) | every other action, including every row action | Review changes · Edit · Open · Retry · Undo · Cancel · Copy pull command |
| `danger` | outlined, danger text | destroys or reverses something | Delete · Revert · Reject · Stop |
| `more` | chevron + text | shows or hides more of the same place (`aria-expanded` / `aria-pressed`) | Show all 8 · Show as table · Details |
| `LinkButton` | see above | navigation only, never an action | Show in chat · Open the design document · Transcript |

There is no ghost or link variant of `Button`. A page has one strong button (`primary` or `positive`), not one per row:
the Inbox's row actions are all secondary. Dialog footers: secondary actions, then the primary last on the right.

### Overlays (`web/src/ui/overlay/`)
- Every panel (menu, popover, listbox) is portalled and anchored to its trigger (`position.ts`): `bottom-start/end`,
  `top-start/end`, flips and shifts to stay inside the viewport, follows scroll and resize, caps its height.
- Escape and outside clicks close and return focus to the trigger. Opening with the keyboard focuses the first (or the
  selected) item; opening with the mouse focuses the panel, so no item looks chosen.
- **Rows** (`.lb-row`): the active row (hover or keyboard) sits on `--sel-bg`; the chosen value has a trailing `✓`;
  danger items are last, after a separator; either every item in a menu has a description or none does.
- **Tooltip:** after 500ms of hover, immediately on keyboard focus; small text on a dark chip at most 320px wide that
  wraps, up to three lines (never cut with …); replaces `title` on interactive controls. Options on the element:
  `data-tip-placement`, `data-tip-delay` (ms), and lines separated by "\n" (each starts a new line, the first a step
  dimmer — the conversation map's ticks).
- Dialogs and toasts: see Shell › Dialogs and toasts.

## Status, marks and the needs-you vocabulary
- `Status` is a word with a small mark: **draft** and **review** (waits for you) an amber dot · **approved** `✓` ·
  **error** `✗` · **neutral** a hollow ring · **progress** the ring spinner. The word always carries the meaning.
- `StateGlyph`: running = the sand ring spinner (Claude Code agents and the CTO: Claude's star `✻`) · waiting for
  input `?` · attention (waits for you) amber dot · done `✓` · failed `✗` · stopped `■` · interrupted `!` · queued `·` ·
  starting `◔` · CTO idle `◆`, asleep or off `◇`.
- **`◐` means only "in progress"** (roadmap status glyphs in `Roadmap.tsx`; the current step of `PhasePipeline`, whose
  other steps are done `✓`, waits for you amber `●`, not yet `○`).
- **One needs-you colour:** amber, as a number, a dot or a box's inner edge (see Colour roles). Design's screen states
  use the amber dot for "changed since approval" and "never approved" alike; the version text beside it tells them
  apart.
- **Words:** "Needs you" for sections and lists (the Inbox, Build's groups, the Define strip), "n to you" for counts,
  verbs on buttons (Approve, Confirm, Answer…, Review merge, Reply…).

## Motion
State changes only (≤ 120ms, `--t-fast`) plus two activity marks: the **ring spinner** (`.spinner`, a 0.85em
partial ring, 0.8s per turn; also the project's "working" mark) and the **typing dots** (`.typing`, three pulsing dots
while an agent writes). Claude's star (`ClaudeStar`) cycles its frames. Reduced motion (Settings › Appearance, or the
OS): the ring stands still, the dots hold at full strength, the star is still, `--t-fast` is 0.

## Accessibility
- AA contrast for every text role in both modes (checked by `palettes.mjs` at generation and spot-checked on rendered
  pages); 3:1 for control boundaries (`--control-border`) and the map's ticks (`--map-line`).
- A visible 2px focus ring on every control (States). Marks are pseudo-elements or `aria-hidden`; roles, names and
  keyboard paths never depend on them.
- Every control has a keyboard path; shortcuts live in one registry (`web/src/shortcuts.ts`) and Settings › Shortcuts
  and data lists them.
- Reduced motion (Motion) and the geometry check (A7) are part of the floor.

## Shell
### PageHeader (`ui/PageHeader.tsx`, `shell.css`)
```
▢ Learning Platform ▾ / Build / Score at submission   Tickets 2  Agents  CTO 1     ● 3 agents working   Work mode ●   ⋯
                                                      ‾‾‾‾‾‾‾ 2px sand rule
```
- One top bar on every page (Claude Code's: 45px with its hairline, 8px insets at both ends, every control 28px): the
  breadcrumb, `meta`, the view tabs, then (right) the stage's activity, its controls, its one strong action, the Run
  control (see Run) and ⋯.
  Pages are siblings: no back arrows (Inbox, Library, Usage and Settings use the same header). When the sidebar is
  hidden (collapsed, or a window < 900px) a sidebar button comes first.
- **Breadcrumb** (Claude.ai's "Projects / Name ▾"): `▢ Project ▾ / Stage / Object`, led by the project's icon (Project
  icons). The project segment is the project switcher (each project row and archived row led by its icon too) (projects ⌃1–⌃9, New project…, Project settings…, Archived projects); the app provides it
  through `ProjectCrumbSlot`, and app-wide pages (Settings, Usage) have none. The page segment is plain (the page's
  `h1`). The object is what the page shows inside it — in a room, `Chapter n ▾` with the chapter's actions. Segments
  with a menu are `CrumbButton`s (28px, 14px, radius 8, quiet until hovered); every segment has 8px of side padding,
  so the first segment's text sits on the 16px gutter. Below a 900px **page** width (container query) the object hides
  and the project shows its icon only.
- **Folding, never overlap:** only the object segment shrinks (it truncates first); the project and page segments keep
  their size, and every other part of the header is `flex: none`. A page with many controls folds them by fixed page
  widths (Build, below); as a last resort the breadcrumb clips at its own edge (`overflow: clip`, a 4px margin for focus
  rings) rather than run under the tabs. `npm run check:layout` asserts that no two header parts overlap.
- **View tabs** are a `Segmented` drawn as underlined text: the options in ink-3, the current one in ink with a 2px sand
  rule on the header's bottom edge. A count after a tab is a plain amber number (`.seg-count`). Room stages have no
  view tabs here: their output's views sit in the output's bar (see ChatLayout); in chat view the header holds Open.
- **Names:** the stage as the sidebar says it; the room's own name ("Product") is the title's tooltip. The object is a
  chapter or a ticket. The stage number (`n`) goes to the title's tooltip only.
- **⋯ holds only this page's actions and settings.** A room's ⋯: Briefing, Repository ▸ (read-only, with its commit),
  Chat settings. Build's ⋯: Build settings. App settings live in Settings and the palette; the project menu holds
  projects, New project, Project settings and Archived projects.
- **Chapter switcher (owner, 2026-11-03; replaces "one chapter control"):** the breadcrumb's `Chapter n ▾`
  (`ChapterCrumb`) lists the chapters, as Slack's and Linear's switchers do: **Current** — the open chapter, checked —
  then **Past chapters** newest first, each with its title and closed date, or "to confirm" while it waits for the owner
  (`chapters.ts switcherRows`, the sidebar's data). Choosing one opens it as the sidebar's list does (`openChapter`:
  unfolded in the room's scroll). ↑ ↓ Home End and Enter work as in every menu. Chapters have no rename (their title is
  proposed and confirmed when they close). The sidebar's past-chapter list stays.
- **Chapter actions** are quiet 28px ghost icon buttons in the header's right group, after the agents' avatar stack:
  **Wrap up** (Lucide `list-checks` / Codicon `checklist`: summarise and review the proposals; the chapter stays open)
  and **Close chapter** (Lucide `archive` / Codicon `archive`: file it and start the next; ⌥N). Each has an `aria-label`
  and a two-line tip: "Name · shortcut", then a short description. When unavailable (`chapterActionReason`: "This
  chapter is closed", "This chapter has no messages yet") the button is `aria-disabled` — still focusable, so the tip
  with the reason is reachable — and does nothing. Below a 900px **page** width (`layout.ts HEADER_FOLD`, the width
  where the breadcrumb's object hides) they fold into ⋯ as its first items, disabled with the reason as description.
- **Agents (Slack's channel members button):** `RoomParticipants` — up to three role marks overlapping (each ringed in
  the canvas) and the agent count; only the count in a narrow conversation. It opens a popover: "Agents in this chat",
  one row per agent (the intro card's `AgentRow`: mark, name, a **Lead** tag, role; then provider · model · effort and
  how it replies), the lead first. A row opens that agent's model settings (and Edit role…); **Manage agents…** opens
  Chat settings › Agents (add, edit, remove).
- **Model names** (owner, Nov 2026: friendly names, raw ID in the tooltip): wherever a model is shown to the owner — the
  agent rows (intro card, agents popover), Chat default in chat settings, a reply's model on hover, a running reply's
  name tooltip, the reviewers on Merge, the Usage tables — it is the provider catalog's display name for the exact model
  id (`modelNames.ts` `modelName`, `<ModelName>`; catalogs fetched once per provider, `catalogs.ts`), e.g. "Claude
  Opus 4.5", with the raw id in the tooltip. Until the catalog has loaded, or when it has no name for that id, the raw
  id itself: an explicit fallback, never a reworded id.
- **Activity:** `HeaderActivity` — "● n replies" (rooms) or "● n agents working" (Build). In a room the activity line
  above the message box is the one Stop; the header adds Stop only when the conversation is not on screen.
- **Settings** puts its sections (Appearance, Themes, Accounts, Defaults, Budgets, Shortcuts and data) in the bar's view tabs,
  like the Library and Build.
- Props: `n`, `title`, `titleTip`, `object`, `objectTip`, `meta`, `views`, `activity`, `actions`, `primary`, `menu`,
  `menuLabel`, `className`. Container queries: < 640px the object and meta hide; < 520px the activity keeps only its
  dot. The activity's words are their own span (`.page-head-activity-label`) so a page can keep only "● n" (its tooltip
  keeps the words).

### Sidebar (navigation only, `components/Sidebar.tsx`, `shell.css`)
Claude Code's dimensions: 288px (drag its right edge for 240–400px; ← → on the focused edge, double-click resets),
collapsible; rows 32px, radius 8, 8px from the sidebar's edges with the text 12px into the row; 14px text, 16px icons.
```
◆ Assembly Line        ⌕  ◧  ← the app row (45px; its hairline meets the top bar's): ⌘K search, collapse (⌘B)
▣ Inbox                  10  ← plain amber number: everything waiting for you (⌥0)
⌕ Search                 ⌘K  ← the command palette
▤ Library
─────────────────────────
Stages                       ← section label (ink-3)
1 Define                  4  ← bold name + amber count when items wait; the count opens the Inbox for the stage
2 Design          design draft
3 Plan          no roadmap yet
4 Build                   3
Past chapters          3  ⌄  ← the current stage's past chapters
─────────────────────────
◔ Usage   Claude 5 h 41%  ⚙  ← the live plan limit; Settings as an icon button
```
- **Stages:** each row is a small numbered box, the name, and one right-aligned status (`stageStatus.ts`) in one of two
  forms: if anything in the stage waits, the name is bold and the status is an amber count (the Inbox's count) that
  opens the Inbox filtered to the stage; otherwise one neutral fact in `--ink-3` (ink-2 on the selected row), never
  coloured — Plan's "2 to mark Ready" included (marking Ready is not an Inbox item). Plan's "n blocked" counts the steps
  with a block marker, the same count as Plan's header chip. An unapproved draft never reads "approved".
- **Setup** (a one-time section first in the scroll area, `SetupCard`): "Set up this project · n of 4" with ×, then four
  rows — Approve the spec → Approve the design → Mark steps Ready → Turn on Work mode — each opening its page (Define,
  Design, Plan's roadmap, Build). Each row's mark is an explicit server field (`GET /projects/:id/stages` `setup`): a spec
  / design document has an approved version; a roadmap step is Ready or past it; Work mode is on. Done: a green ring with
  a check and the label in ink-3; not yet: a 3:1 ring. On the sidebar's grid (label 12px into the row, × on the counts'
  edge, 32px rows, a hairline below). × dismisses it for the project (`POST /projects/:id/setup/dismiss`, migration 33);
  once all four are done the server records it and it never returns. The rail leaves it out. (New project has no
  description field: the owner declined it.)
- The project switcher is not here: it is the top bar's first breadcrumb segment.
- **Past chapters:** only the current stage's (newest first, 8 before "Show all n"), behind a fold row; the toggle is
  remembered per project and stage; a chapter waiting for its title says "to confirm" with the amber dot.
- The current row sits on the selection grey. Rail (900–1179px): icons and stage numbers; a waiting count is an 8px amber dot on the icon's (or number's) top-right corner (VS Code's activity-bar badge), the number in the row's tooltip and back in full when the rail expands on hover or focus. ⌥1–⌥4 switch stages.

### ChatLayout (`ui/ChatLayout.tsx`, `shell.css`, `web/src/chatLayouts.ts`)
A room stage's conversation with its output attached (Define, Design, Plan), modelled on ChatGPT's documents. Three
views (`ChatView`):
- **chat:** the conversation full width, its reading column centred; the output is closed.
- **split:** the conversation on the left, the output on the right at ≈ 62% (the golden ratio), resizable 45–75% by
  drag or from the focused handle (← → 2%, ⇧ 8%, Home/End; double-click resets); the chat keeps ≥ 360px, the output
  ≥ 420px.
- **output** (full view): the output alone. The conversation stays in the tree, invisible and click-through, except its
  message box, which floats at the bottom in the document's column (A4: 768px, centred; on the canvas, so the document
  doesn't show through the box).
- **Controls, explicit only:** in chat view the page header's **status chip** (`OutputChip { id, text, tone, tip }`,
  decision 2): the output's name and state from explicit fields (`web/src/outputChips.ts`: `Spec v4 · Draft ●`,
  `Design v2 · 3 screens to approve ●`, `Roadmap · 2 to mark Ready`), amber dot = waits for you, green = approved, none
  for a neutral fact; it opens split. Full view / Exit full view and Close in the output's bar; ⌘\ chat ↔ split
  (`app.output`) and ⌘⇧\ full view (`app.fullView`) in `shortcuts.ts`. Nothing changes the view because an agent
  replied. **Below 1180px** there is no room for split: it shows as full view.
- **The output's bar — one row (Outputs, G7/G8):** 45px (Claude's bar), 28px controls, 16px in on the left and 8px on
  the right. `outputBar` (the views as underlined tabs in `.cl-tabs`, or a name), then whatever the output adds with
  `<OutputBar>` (a portal into the bar's slot, so the output keeps its own state: the spec's mode, the roadmap's filters),
  then `outputActions`, then Full view and Close. The stage's **one strong action** lives here (Approve v4, Approve
  design…, Mark Ready with steps checked), never in the page header; at most one primary/positive button is visible per
  page state. Parts fold by **container queries on the output pane** (`cl-out`), never wrap into a second row (e.g. Plan's
  views as pills down to a 700px output, else a `View: … ▾` select; under 900px its Changed, Proposed changes and Add fold
  into one ⋯ menu; under 680px Notes keeps only icon and count). A document's bar (the spec, Design's Document, the
  Technical design) folds under a 760px **bar** (`layout.ts DOC_BAR_FOLD`, measured: split view at 1440): Edit moves
  into ⋯ (its first item) and "n changed" becomes Review's count ("Review 3 changes"); a document under the output's
  tabs also drops its state chip there, and under a 680px output the tabs tighten (8px apart, no side padding) and the
  hairline after them goes, and **Approve design…** reads **Approve…** (its full label in the tooltip and accessible
  name) — so the name keeps at least 20ch, or its whole title when shorter (`check:layout`, also with a 40-character
  title). A document
  that is a stage's output (DocumentsTab) puts its title line in the bar too (`useInOutput()`). The conversation has no bar.
- **Chrome budget:** an output's content starts ≤ 90px from the window's top (page bar 45 + output bar 45), in split and
  full view (`npm run check:layout` measures it, the bar's fit and the strong-button count).
- **An empty chapter:** the box is pinned to the bottom of the pane as in a chapter with messages, with its starter chips
  just above it in chat and split view (ChatGPT's suggestions); in full view the starters leave the layout, so the box
  floats alone over the document. `check:layout` measures every view.
- **Toasts and full view:** ChatLayout measures the message box; the toast stack sits 16px above its top
  (`--toast-bottom` on the root). **Full view and the box (A1):** a prose output (`prose`: the spec, Design's Document,
  the Technical design — each without its Notes panel) lets the box float, and its scroll area ends with the box's
  height plus 32px (`--cl-foot`), so the last lines scroll clear of it (ChatGPT's canvas). Tables, boards and panels
  (Plan's roadmap and an item's details, Design's screens and notes, a document with its Notes panel) **dock**: the
  output ends at the box's top, so no row, frame or panel bottom is ever under it. `check:layout` asserts both in full
  view, at 1100px (split shows as full view) and with Plan's rows and details open.
- **No remount:** both panes keep their place in the React tree and CSS grid areas place them, so scroll positions and a
  half-written message survive a change of view. The view and the split are remembered per **project and stage** (id
  `<project>.<stage>`, localStorage `al.chat.<id>`; `chatView.ts parseChatPref`), so one project's view never opens in
  another; every stage starts in chat view (the owner's choice). The key from before (`al.chat.<stage>`) carries only its
  width over. **No output yet → chat view** (explicit rule, `hasOutput`): Define until any document exists, Design until
  its design document exists; the header's chip is then plain text (nothing to open) and ⌘\ does nothing. Plan's roadmap
  always counts as an output (its empty state has Add phase).
- **Room stages** (`chatLayouts.ts` `chatLayoutId(project, stage)`): `revealOutput(project, stage)` (a document chip,
  the Inbox, a link: chat → split), `revealConversation(project, stage)` (full view → split), `reviewOutput(project,
  stage)` (a deliberate review — "Review changes" in Define — opens full view). `useChatView(id, hasOutput)` shares the
  state.
- Props: `id`, `hasOutput?`, `conversation`, `output`, `outputLabel` (names the pane and its buttons), `outputBar?`, `outputActions?`,
  `className?`.
  CSS: `.cl` with `.is-chat | .is-split | .is-output`, `.cl-chat`, `.cl-output`, `.cl-bar`; `.pane-title` for a plain
  name in a bar; `.doc-scroll` for a document filling a pane.

### SplitView (`ui/SplitView.tsx`, `shell.css`)
A main area and a side panel on the right; only Build uses it (Agents, CTO). No swapping. Two kinds (`kind`):
- **Reading** (a transcript; transcripts need a measure): docked (≥ 1180px), the panel's share is 50% by default,
  within 360–760px and 25–62%, resizable by drag or from its focused handle (← → 2%, ⇧ 8%, Home/End, Enter hides,
  double-click resets).
- **List** (Decisions · Notes): a fixed 320px column (`--panel-w`, Claude Code's right panel), no handle.
- Either can be hidden from its header, leaving a 36px rail with Show. **Below 1180px** the panel is an overlay (Esc
  closes). The panel's header is Claude's bar: 45px with its hairline, 28px controls, 8px insets on both sides (a plain
  title's text sits 8px further in, on the body's 16px gutter).
- The share and whether the panel is shown are remembered per id (localStorage `al.split.<id>`); `useSplitView(id)`
  shares the state.
- Props: `id`, `main`, `panel`, `mainLabel?`, `panelLabel`, `panelHeader?`, `kind?` (`reading` | `list`), `defaultShare?`,
  `defaultOpen?`.
  CSS: `.sv-*`.

### RoomConversation (`components/RoomConversation.tsx`)
`onProviders`, `welcome?`. Renders the open room's chapters, messages, activity line, message box and chapter confirm
bar, all in one column (Alignment, A1–A6); the CTO's conversation (`build/Cto.tsx`) uses the same
`.chat-area › .chat-scroll › .conv-col › .chat-inner + .conv-foot` structure. Header pieces are separate exports: `RoomParticipants { onSettings }`, `ChapterCrumb`, `ChapterActions`,
`roomMenuItems({ onBriefing, onSettings, chapterActions })`, `useRoomActivity()` (→ `{ count, stop }`), `useRoomShortcuts()` (⌥N).
- **One continuous scroll per room.** Past chapters come first as folded dividers:
  `⌄ <title> · <date> · <n> decisions · <Document> v<n> · <n> roadmap changes` (`chapters.ts dividerParts`; each part
  only when the records have it). Unfolded: the confirmed summary, then the messages, read-only. The current chapter's
  divider carries the day of its first message ("Chapter 4 · Today"); later day changes get their own divider.
- **Messages** (`components/MessageItem.tsx`, `app.css` messages block): no avatar column. **Your messages** are raised boxes
  on the right with Claude Code's numbers: at most 85% of the column (`--msg-max`), padding 12/16 (`--msg-pad`), radius
  12 (`--r-msg`), on `--msg-owner` (the hover surface); the box's right edge is the column's right edge (A1). Their
  recipients and time show on hover. **An agent's reply**
  is plain text (`Prose`) under a name line — a 20px role mark inline before the name, name in the participant's colour, role, time; model, effort and sequence
  number on hover. Reply, Copy, Edit and resend, Retry float in a small toolbar over the message's top right on hover or
  focus. Replies over 24 lines are cut with "Show n more lines" (`messageFooter.ts`). `test/ui-consistency.test.ts`
  checks that your messages are boxes on the right and replies have no box, with these numbers.
- **Tool activity** (`activitySummary.ts`; Claude Code's "Ran 2 commands, read 2 files ▸"): one folded ink-2 line
  between a reply's name line and its text — "Read 2 items, searched once, edited 1 item · 1 failed". It is built only
  from explicit counts: the tool calls per label verb (`server/core/toolLabel.ts` VERBS) that the server counts per run
  (`RunActivity.summaries`, sent as `activitySummary` with the discussion) — or, once a reply's entries are loaded or
  streamed, the same count from them — through a fixed verb → phrase table (run → commands, load → skills, the verbs
  that act on many kinds of thing → items, the query verbs → times). A reply that only reasoned reads "Thought". Open,
  the full activity (`ActivityPanel`) sits under the line.
- **Footer:** one wrapping row of change chips (`EditChip`: an outlined box with a Lucide icon — document, screen,
  notes, roadmap — the label cut with …, and the version in mono, never hidden; versions of one document merge into a
  range "v10 → v11"), then pending hand-offs and states. A retried failure is one muted line linking to
  its retry through `meta.retriedAs`.
- **Activity line:** who is replying, waiting or next (spinner; parts divided by thin rules) with Stop.
- **Message box** (`components/Composer.tsx`, `app.css` composer block; Claude.ai's composer, tokens `--r-box` 20,
  `--box-pad` 12, `--box-ctl` 32): always pinned to the bottom of the column (the sticky footer, A2), in a new, empty
  chapter too. One box (on `--surface-hover`: `--surface` was only 1.13:1 against the canvas; its hairline turns to the
  3:1 `--control-border` while focused) holding, top to bottom: the **attached files** as chips (when there are any);
  the **text area**, two lines tall and growing to twelve; and the **controls row** inside the box at its bottom — on the
  left **+** (a menu: Upload files), **To:** (recipients, a chip that opens the picker) · the reply mode ("Only when
  addressed", automatic up to n, "Until they settle"; `MODE_LABEL` / `modeLabel` in `lib.ts`); on the right **New topic**
  (when given), help (shortcuts and commands) and the 32px **Send** square (ink when there is something to send). Enter
  sends, Shift+Enter is a new line. The row never overflows: the composer is a container and the row folds at fixed
  widths, in this order — < 460px the mode keeps only its icon; < 420px help hides; < 280px the names become a count
  ("To: 2 ▾"; the names take at most 12ch before that) — so it stays one line. Reply, edit, refused, not-attached and confirm notices sit as bars
  above the box, at the column's width; a bar's text wraps (never cut with …) and its buttons move under the text as one
  group when the column is narrow (G19). Starters (`starters.ts`) sit just above the box in an empty chapter. Like
  ChatGPT's suggestions, a complete prompt is **sent on click** to the To: line's recipients (a draft in the box stays);
  a template with a blank (`on: 'fill'`, shown ending in "…", e.g. "Draft a one-page spec for …") fills the box instead.
  Each starter's `on` field decides; nothing is guessed from its text.
- **Attachments** (Claude.ai's file chips): **+ › Upload files**, dropping files on the box (a dashed accent frame says
  what dropping does) or pasting a file attaches it. Each file is checked before any byte is sent (`uploads.ts`: the
  types sources support — PDF, Word .docx, Markdown, plain text, PNG, JPEG, GIF and WebP images — and 50 MB (images 3.75 MB); anything else is named in a "Not attached"
  bar), then uploaded through the sources endpoint with the chat's group id, so it lands in the project's Sources
  (Library) like any upload. In the box a chip shows the type's file icon, the name, the size — or, while uploading, the
  share sent (a 2px accent bar, `role="progressbar"`) — and × (removing a file this upload added deletes it from Sources
  again; a re-upload of a file already there only detaches it). Send waits for uploads. A file already in another chat's
  sources is refused with what to do (make it project-wide in the Library). The message records its attachments
  explicitly (`message_sources`, migration 31: message, source, order and a snapshot of title, file name, type and size)
  and the server checks each one (in this project, readable by this chat, at most 10, no repeats; a command takes none).
  After sending, your message shows them as chips under its text that open the source in the Library's Sources tab (a
  source deleted since is named but disabled). An edit keeps them. A message may be attachments only. **The agents are
  told**: the app adds one line to the owner's message as they receive it (`context.ts` `attachmentsLine`) — "Attached
  sources — read them with read_source {source_id} or search_sources: "title" [src_…] (file name); …" — written from the
  recorded link, never parsed from the text; their existing source tools (`list_sources`, `search_sources`,
  `read_source`, scoped to the project and the chat's group) read them. Links are pasted as text (no URL fetching).
- **Images** (owner, Nov 2026: accept images, not CSV): PNG, JPEG, GIF and WebP — the exact MIME list and the matching
  extension in the browser (`uploads.ts` `IMAGE_TYPES`), the extension confirmed by the format's signature on the server
  (`extract.ts` `detectKind`) — through the same + › Upload files, drop and paste; a pasted image (a screenshot) is named
  "Pasted image n.png" (its type's extension). Images are at most **3.75 MB** (`MAX_IMAGE_BYTES`, smaller than
  documents' 50 MB): Claude's API refuses an image over 5 MB once base64-encoded, the tightest provider limit. **A large
  image is shrunk in the browser before upload** (owner, Nov 2026, like ChatGPT and Claude.ai; every attach route, the
  Library's too): one fixed rule, `uploads.ts` `shrinkPlan` — a long side over 2000px is scaled to 2000px (same ratio)
  on a canvas and re-encoded in its own format (PNG stays PNG; JPEG and WebP at 0.9); still over 3.75 MB (or within
  2000px but over 3.75 MB) → JPEG 0.85, then 0.7; still over → refused ("larger than 3.75 MB"). An image within 2000px
  and 3.75 MB uploads unchanged. A GIF is never resized (a canvas would drop its frames): over 3.75 MB it is refused,
  saying so. The file keeps its name, its extension changed if the format did; the chip shows the size sent. An image
  is a source like any other (Library › Sources, with a 40px thumbnail and "Image" in place of passages; its page shows
  the image) but has no text: nothing is chunked, and `search_sources` skips image MIME types. In the box its chip shows
  a thumbnail; in the sent message a 120×90 thumbnail; both open the **image viewer** (a large dialog with the whole
  image, its file name and size, and Open in Sources). Whether a source is an image is decided by its MIME type only.
  **The agents see it** when their provider and model take images (`ProviderAdapter.imageSupport`, explicit per
  provider): Claude CLI — every model; the image goes as an Anthropic base64 `image` content block in the stream-json
  user message, and read_source's result as MCP `image` content. ChatGPT — when the `/models` row's `input_modalities`
  includes "image"; the image goes as an `input_image` (data URL) in the user message, and read_source's result as an
  `input_image` in `function_call_output`. OpenRouter — when the model's `architecture.input_modalities` includes
  "image"; `image_url` parts in the user message; never in tool results (chat-completions tool messages are text).
  Not reported = no. The attachments line says per image "image, attached to this message", "this model can't view
  images", or "not attached to this turn (over 20 MB of images)" (newest messages' images first, `MAX_TURN_IMAGE_BYTES`);
  read_source on an image returns the image, or says the model can't view images. In the box, an image chip names the
  recipients whose model's catalog entry doesn't report image input ("· GPT can't see images", the model in the
  tooltip).
- **Confirm bar:** while a closed chapter waits, a bar above the message box (amber border) says "Chapter n closed.
  <Lead> proposes “title”." with **Confirm**, **Edit…** and **Skip** — all secondary: the page's one strong button is
  the stage's own action (G8).
- **Guests:** @suggestions list other rooms' agents as "guest from <Room>"; members and @all first.
- **Conversation map** (`components/ConversationMap.tsx`, `conversationMap.ts`, `shell.css`; Conductor's size): a 28px
  rail beside the column — a 16px gutter to the right of a centred column, or in the pane's right gutter (just left of
  the scrollbar) when the column is left-anchored (A5); it never covers text. **One tick per message you sent** (`authorKind === 'owner'`, notices excluded) across
  **every chapter** of the room, in order. Every tick is at the same 8px pitch. Each chapter is a timeline segment: a
  1px spine (`--map-line`) down its left edge, a 5px `--ink-3` dot at its top for the chapter itself, its ticks
  branching off the spine; chapters are 16px apart, so the spine breaks between them. (G6: a group of three equal
  lines with gaps between groups read as a ☰ menu icon.) Your messages' ticks are 20px × 2px lines (`--map-line`, 3:1) in 8px hit rows; those
  whose message (`#m-<id>`) is on screen are `--ink` (measured on scroll and resize, nothing guessed). Past chapters'
  messages come from `GET /rooms/:id/map` (per chapter: id, seq, time, first line ≤ 120 characters cut at the first
  newline); the current chapter's from its live messages. Shown from two of your messages in the room.
  - Hover (120ms) or focus: a two-line tip — "<chapter title> · <chapter date> · <time>" and the message's first line;
    a chapter tick shows the folded divider's label (title · date · decisions · documents).
  - Click or Enter: goes to the message (`scrollToMessage`: centred, flashed; `scrollMotion()` respects reduced
    motion). A message in a folded past chapter unfolds it first with `toggleChapter` — the divider's own mechanism —
    then scrolls once its messages are in. A chapter tick does what the sidebar's chapter link does (`jumpToChapter`:
    unfold, divider into view); the current chapter's goes to its "Chapter n · day" divider (or the top).
  - **⌥↑ / ⌥↓** (Alt+↑ / Alt+↓; `conv.prevTurn` / `conv.nextTurn`): your previous / next message, relative to the
    topmost one on screen (or the one the map last went to, while it is still on screen); with none on screen, the
    nearest above / below (`stepTurn`). Handled only when focus is not in a text field, a tree, grid, listbox, menu or
    dialog (`mapKeyTarget`) — the roadmap's ⌥↑ move and the org chart's sections keep their keys there.
  - A `nav` named "Conversation map"; ticks are buttons named "Your message at 10:46 AM: How should we store…" or
    "Chapter 2: Scope of the first release · 26 Oct · 2 decisions". One tab stop (the first lit tick); ↑ ↓ Home End move
    within. The rail centres vertically and, when taller than the pane, scrolls itself to keep the lit ticks in view.

### Run (`components/Run.tsx`, `web/src/runModel.ts`, `web/src/runStore.ts`, `styles/run.css`)
Run the product (docs/ARCHITECTURE.md §9a; Conductor's Run panel). Nothing is guessed: the configuration is the owner's,
or an agent's proposal the owner accepted.
- **Run control**: the page header's last control before ⋯ on every project page (`HeaderEndSlot`, provided by the app;
  not on Settings or Usage). Idle: `▶ Run` (starts Main; with no configuration it opens Set up; a draft-coloured dot when
  an agent proposed one) and a terminal button for the panel. Setting up / starting: `○ Starting…` · ■. Running:
  `● Running` (opens the panel) · `Open ↗` (the address, a new tab) · ■ Stop. Failed: `Failed` in the danger colour, the
  error as its tooltip; it opens the panel. Which run the header shows (fixed): Main, unless Main is not in progress
  and not failed while a ticket's run is in progress. Each button's words are a `.run-ctl-label` span with the name also
  in `aria-label`. One Run control everywhere: no page folds it to icons (Build's header makes room by moving Copy pull
  command into ⋯ instead).
- **Run panel**: a right-side sheet with the reading panel's look and bounds (45px header with 8px insets; 50% of the
  window within 360–760px; Esc or the scrim closes it): the target (Main or a ticket), its state and commit, Start /
  Stop / Restart with "Run setup first", the address with Open, ⋯ **Run actions** with "Remove this checkout…" (the
  recovery for a broken checkout: a confirm, then the folder is deleted and the next Start makes it again and runs
  setup; disabled with its reason while the target runs or has no checkout), the error of a failed run, then the **live log** (Geist
  Mono 12/18 on the surface; stdout in ink; stderr in ink-2 after a small `stderr` tag (10px, a hairline box —
  GitHub Actions' annotations; Node writes warnings such as ExperimentalWarning there, so stderr is not an error by
  itself); the app's own lines in ink-3, and **red only for the app's own lines that report the failure** (the log
  line's explicit `failure` field: "Failed (exit code 1): …", a health check that did not pass — never the text); it follows new
  lines while its bottom is within 24px of view and stays put when you scroll up; the page keeps the newest 2,000 lines,
  `LOG_LINES_MAX`), then the **run configuration** (label/value rows, Edit). The form has one field per configuration
  field: Command and Setup as **one argument per line** (a line is an argument; nothing is split or unquoted), each with
  a live read-only preview under it — "Runs: `npm run dev` in `web`", "Runs first: `npm install` in the repository
  root" (`runModel.runsPreview`: the lines joined for display, the folder) — Folder,
  Address, Environment as NAME / value rows, Health check address, and the two time limits; the server's refusal shows
  inline above Save ("Not saved: …").
- **No configuration**: an empty state that explains it and offers Set up…; an agent's open proposal shows under it
  readably with **Don't use it** / **Use this run configuration** (the decision's two options). Proposals also reach the
  Inbox as decision items; their card shows the same configuration rows above the options.

### Command palette (⌘K, `components/Palette.tsx`)
Go to stages and views, the Inbox, Library sections, Usage, Settings tabs, chapters, documents, screens, roadmap items,
tickets and projects; run commands (Wrap up, Close chapter, New project, Project settings, Work mode, light/dark).
Matching is a case-insensitive substring of each entry's name; sections keep a fixed order (no ranking). From three
characters it also lists chat messages containing the words (the server's full-text search). Look (Claude.ai's search
dialog, Linear's ⌘K): a 640px `Dialog` with no title bar (`bare`) at 12vh from the top, so it does not jump; one bare 48px
input with a search icon, a hairline, 32px rows with a 16px icon slot (empty where an entry has none, so names form one
column) under fixed section labels; no footer hint (the keys are the standard ones). The active row is the selection
background.
- **Kind pills** (Linear's search filters; `web/src/paletteModel.ts`): a row of grey segmented pills under the input —
  All · Chapters · Documents · Screens · Roadmap · Tickets · Messages · Settings. Tab / ⇧Tab in the input step through them
  (wrapping); a click picks one. All shows every section, the long ones only once something is typed, each cut at 8 with
  a **Show all n** row that expands that section in place; a kind shows only its section, uncut, also with nothing typed
  (Messages still needs three characters: while the query is shorter, the Messages section's one line — under All once
  something is typed, a disabled row after the other sections; under Messages its empty state — says **Messages match
  from 3 characters**, `paletteModel.messagesTooShort`).
- **Message snippets are plain text** by fixed rules: the server's hit marks, every `*` and backtick, an `_` not between
  two letters or digits (snake_case stays) and a heading's leading `#`s are dropped.

### Find in the pane (⌘F, `components/FindBar.tsx`, `web/src/find.ts`)
VS Code's and Chrome's find bar: a raised 36px bar at the searched pane's top-right (8px down, 16px in, clear of a
scrollbar) — a 220px field, "3 of 12" / "No results", ↑ ↓ and ✕. The pane is a fixed rule (`FIND_PANES`): the one holding
the focus; else an open document (the stage's output), then the chat's transcript, then the page. Matching is a plain,
case-insensitive substring of the pane's visible text; matches never overlap, cross inline marks (bold, code, links) but
never two blocks (paragraphs, list items, headings, cells, code blocks, quotes). Enter / ⌘G next, ⇧Enter / ⇧⌘G previous
(wrapping), Esc closes and returns focus; the count follows the pane as text streams in. Matches are painted with the CSS
Custom Highlight API (`--find-match`, the current one `--find-current`: info tints), so the documents' and transcripts'
DOM is never changed. Where no pane is on screen, or a dialog is open, ⌘F is the browser's.

### Empty states
Lists (Linear): `EmptyState inline` is one ink-2 line — the title, then the text — and at most one action beside it.
Rooms (ChatGPT's new chat): the welcome card in the column; agents are one line each in fixed columns (mark · name · role
cut with … · model), the role dropping first in a narrow card (G22); starters are one-line pill chips (`.starters`, the
same class wherever a room places them: just above the message box). **Accounts line** (C3, `AccountsLine`): only while
an account this chat's agents use isn't ready (the server's provider status, explicit), the card ends with
`Accounts  Claude · Ready   ChatGPT · Sign in` under a hairline; Sign in opens Settings › Accounts. While the card shows
it, the "isn't ready" banner above the chat leaves those accounts out (one place to say it).

### Dialogs and toasts
- **Dialog / sheet:** a raised window (radius 12, Claude.ai's); a plain title with a close button, the body, then the
  actions (secondary first, the primary last on the right). No native `<select>`, `confirm()` or `title` tooltips.
- **Toasts** (`toast()`): dark chips stacked at the bottom-right, 16px from the edges, at most 360px wide, newest at the
  bottom, at most three; each leaves after 5s; the same message is not stacked twice. On a page with a conversation the
  stack sits 16px above the message box's measured top (`--toast-bottom`, set by ChatLayout).
- **Undo (A5; Linear's and Gmail's undo toast):** a one-click action that is hard to take back acts at once and shows a
  toast with an outlined **Undo** for `UNDO_WINDOW_MS` (10s, `store.ts`; the server allows the same window plus 5s for the
  request, `server/core/approvals.ts`). `toastUndo(text, undo)`; a refusal comes back as an error toast with its reason.
  - **Approve vN** (the spec, a stage document, Version history, the Inbox: `store.approveVersion`): every approval is
    recorded (`document_approvals`, migration 32) with what it replaced; Undo restores exactly that — the earlier
    approved version (or none) and the version's own status. Refused, with the reason, when something newer depends on
    it: a later approval in the project, a roadmap step moved into Specified, Designed or Ready, a new ticket, or a
    design document (its approval also approves screens; Approve design… has no Undo). Approvals before migration 32
    have no record and no Undo.
  - **Confirm a chapter's title** (the Inbox, the room's confirm bar; `confirmChapterWithUndo`): Undo returns the
    chapter to "to confirm" with its title and summary from before (`chapter_confirmations`).
  - **Work mode off** (Build's switch): acts at once — Undo turns it back on. Undo replaced the "Turn off Work mode?"
    confirm.
  - **Delete a roadmap item** (Plan's details ⋯): acts at once, toast "Deleted “x”" with Undo, which reverts the
    delete's own history event (`DELETE /roadmap/items/:id` returns its `eventId`; the sub-items removed with it come
    back too) and says "Restored “x”". It asks first only when sub-items would go with it.

## Pages: the stages
Every stage puts its CSS in `web/src/styles/<stage>.css` (imported once in `main.tsx`). Rules: the output is the
stage's output, never a placeholder; one strong action per page; stage-specific settings in the page's ⋯. The old
right-column tabs that other code still opens (`store.setRightTab`) route explicitly: Review → Inbox, Knowledge/Sources →
Library, Roadmap → Plan, Documents → the stage's document view. View choices live in the store: `planView`
(`'roadmap' | 'tech'`) and `designView` (`'screens' | 'document'`); Define has none.

The reference example is Define (`components/Chat.tsx → DefineRoom`):
```tsx
const ws = CHAT_LAYOUTS.define;
<main className="chat page-main" aria-label="Define">
  <RoomHeader stage="define" actions={actions} conversationVisible extra={<OutputChip id={ws.id} {...specChip(roomDoc)} />} />
  <ChatLayout id={ws.id} outputLabel="Spec"
    output={<SpecWorkspace />}   {/* its bar: <OutputBar> inside the spec */}
    conversation={<RoomConversation variant="column" onProviders={actions.onProviders} welcome={<DefineWelcome />} />} />
</main>
```

### Define: spec and chat (`components/Spec.tsx`, `styles/define.css`)
No views: the output is the spec. Its one bar (G7 — the old Needs-you strip, document line and changes bar are gone):
```
Assessment engine spec ▾  ● Draft v4  3 changed ▾     Notes 2  Review changes  Edit  [Approve v4]  ⋯  ⤢  ✕
Outline                 Assessment engine — specification
  Goals                 Goals …
  Data model        ●  ┃ Data model                                   Changed in v4
```
- **One bar order for every document (A4):** `[Name ▾] [● Draft vN] [n changed] … [Notes n] [Review changes] [Edit]
  [Approve vN] [⋯]` — the spec, Design's Document and Plan's Technical design alike (`DocSections.tsx` holds the shared
  parts). Edit is a button (it toggles to "Done editing"), never only in ⋯; a stage document's "Changes since vN | Full"
  switch is the Review changes toggle (on by default there, D4).
- The document is the room's document (`groups.document_id`), first in the switcher; ⋯ has Rename,
  "Use as this chat's document" for another one, history, export, restore. **Approve vN** is the green `positive`
  button and the page's one strong action; in chat view the header's chip says `Spec v4 · Draft ●`.
- Changed sections come only from the server's per-version records (`detail.changes`), matched to headings by exact
  path; `specSections.ts` cuts the text at its headings exactly as the server's `parseSections`. The outline shows only
  where the text keeps 480px beside it: a spec area (the scroll area's content box) of at least **1000px** = 480 + 2 × 16
  (gutters) + 2 × (220 + 24) (`--outline-w` + `--outline-gap`, the outline's track and its mirror), with or without
  the Notes panel (`check:layout` asserts the 480px column in every view and width; the full-view box follows the same
  rule on the chat's scroll area, `doc-col`); "n changed ▾" lists the same sections at any width. **Review changes** is the exact
  block diff (`docDiff.ts`) with Undo per change, and opens the spec in full view (`reviewOutput`).
- A message's document chip opens the spec beside the chat (`revealOutput`: chat → split), scrolls it to those sections
  and marks them briefly; it never replaces the spec with a diff.
- What else waits for the owner in Define is answered where it was asked (decision cards in the chat, the chapter's
  confirm bar) and counted in the sidebar and the Inbox — not repeated over the spec.
- Documents (`components/Documents.tsx`) show one line in the same order: the title is the document picker, the status
  one fact from `docStatus`, n changed, Notes n, Review changes, Edit, Approve vN, ⋯ (Rename, Version history, the
  approved version, export, restore). Inside a stage's output that line is part of the output's bar (Design's Document,
  Plan's Technical design), and the text is read by sections like the spec's.
- **Section links (B4a; GitHub's heading anchors):** each section has an anchor (`specSections.ts sectionSlugs`: the
  heading's text without emphasis and code marks, lowercased, every character but letters, digits, spaces, hyphens
  and underscores removed, spaces → hyphens, repeats "-1", "-2"…). Hovering (or focusing) a heading or an outline row
  shows **Copy link** → `/p/<project>/<stage>?doc=<document>#<anchor>`; opening it opens the stage on that document,
  scrolled to the section (a toast says so when the section is gone).
- **Notes on sections (B4b; Figma's comments, Design's Notes panel):** on the spec and the technical design
  (`NOTE_KINDS`), a heading's **Add note** opens the Notes panel (320px beside the document; below it in an output
  under 848px) with a box on that section. The text never gets narrower than 480px for it (E1, `check:layout`): beside
  the panel the outline follows the spec area's 1000px rule (an output of 1320px plus its scrollbar); a section with open notes shows their count at its heading. **Notes n** in
  the bar toggles the panel (remembered). Notes are open until resolved: by you (✓, Reopen on a resolved one), or by
  the stage's lead agent, who sees the open notes in its turn note and resolves one with `resolve_note` and a
  one-line resolution (shown under the note). Server: `section_notes` (migration 32), by exact heading path and the
  version written on; `/documents/:id/notes/sections`, `/section-notes/:id`.
- **No documents by hand (owner, 2026-11-03):** documents come only from the stage's lead agent (single writer); the
  owner edits, renames and approves them. There is no New document anywhere; the empty spec says only "No spec yet ·
  <Lead>, the lead agent, writes it here." (`POST /projects/:id/documents` refuses with 403.) Sources and references
  are uploaded in the Library's Sources.
- **The intro card** (an empty chapter, Slack's and Teams' channel intro): the stage's purpose, the spec line only when
  a spec exists, then the agents as rows (`AgentList`: mark, name, Lead tag, role; provider · model · effort and how
  it replies, `lib.ts replyBehaviour`). Nothing else: the reply mode sits under the message box.
- **Document type (ChatGPT's writing blocks):** text 16/26, h1 24/32, h2 20/28, h3 16/24, a 768px column; an output
  narrower than 600px reads at 15/24.

### Design: Screens · Document (`components/design/*`, `styles/design.css`)
Figma's layout: layers on the left, the canvas, comments on the right.
```
┌ conversation ─────────────┬ ▣ Screens  Document          [▯|▭|▭▭] [50% ▾] [Notes 2] [Approve design…] ⤢ ✕ │
│ messages …                │ Screens 5        │ ● Question list v1 Approved  ● Question v1→v2 │ Note on …  │
│                           │ ● Question list  │ [frame]                      [frame]          │ Not sent 2 │
```
- The output has two views, **Screens** (default) and **Document**, as underlined tabs in its one bar; the board has no
  toolbar row of its own (G7): device (icons, Figma's frames), zoom (the board's 25–75% or Fit/100% on one screen),
  **Notes n** and **Approve design…** sit in the bar (G8: not in the page header). The conversation is the same as
  Define's and Plan's: no Chat | Notes tabs (G10).
- **Screens:** the screens list (240px, Figma's layers; each screen's state from the latest approval set: green dot
  approved, amber dot changed or never approved; a sand dot = a version newer than you last opened; note-count badges),
  then one group, **Roadmap items with a UI** (roadmap steps, so it never reads as a screen state): the Specified ones
  first, each marked **Linked** or **Not linked yet** (a design link to this document, an explicit field), then the
  **Designed** ones. (Links are to the design document, not to one screen, so no row claims a screen.) The main area is the **board** (every screen as a
  live frame at one shared scale per device, remembered; frames load only while on screen), one **screen** (a one-row
  header: the screen, versions ‹ v2 ›, its state, Compare, Add note; click-through between screens) or **Compare** (two
  versions side by side). ▣ in the bar hides the screens list; in an output under 720px wide the list is left out
  (container query) and every screen stays reachable from the board.
- **Notes** (decision 5) are a 320px panel beside the stage (Figma's comments), opened by **Notes n** or N. A note is
  written on the open screen (version and device width recorded) and stays a draft until **Send to Designer** (a
  secondary button): one owner message whose text the app writes from the notes' fields. Under 720px the panel sits
  under the stage, half the height each.
- **Document:** the design document's own line joins the bar (title, state, Edit, ⋯; no Approve — the page has one),
  then the screens table (each opens in Screens) and the document.
- **Approve design…** (the page's green `positive` action; also the Inbox's Review… and the palette) opens one sheet:
  the document version, every screen with its version change (Compare), unsent notes, and the linked roadmap steps with
  a **Mark Designed** checkbox each. The button says exactly what it approves ("Approve 3 screens"). Changed screens are
  approved without a new document version. In chat view the header's chip says `Design v2 · 3 screens to approve ●`.
- Keys (never while typing): J/K screens, [ ] versions, 1–3 device, F Fit/100%, C Compare, N note, Esc back to the board.

### Plan: Roadmap · Technical design (`components/Plan.tsx`, `styles/plan.css`)
```
▢ Learning Platform ▾ / Plan / Chapter 3 ▾  6/15 done                                     (TL PM ▾)  ⋯
Roadmap  Technical design  [Needs you 2|Held up 5|Building 5|All]        ⌕  ● Changed 5  Add   ⤢  ✕
☐ Item                              Status        S D T   Blocked by   Ticket   │ Details (320px)
☐     ├ ● Score at submission       ○ Specified   ✓ ✓ –                         │ Path to Ready …
☐     ├ ● Append-only attempt log   ! Blocked     ✓ – –                Working  │ Blocked · since 2:03 PM …
```
- The output has two views, **Roadmap** and **Technical design** (an amber "!" after it when steps need a
  technical design and none exists), as underlined tabs in the output's one bar; the conversation is the **Engineering
  chat**. `/p/<id>/plan` (and the old `/roadmap`) open it. In chat view the header's chip says `Roadmap · 2 to mark Ready`
  (neutral), or `Roadmap · 1 blocked ●` (amber, first) while Build has stopped on any step (`outputChips.planChip`).
- **The bar (G7: no filter row):** the views as pills (Linear's view tabs) in split and full view alike, from a 700px
  output (A14: one fixed container breakpoint); under it one `View: Needs you ▾` select (the "View:" prefix drops under
  680px); ⌕ opens a search field (also /; under 900px the pills show as the select while it is open); **Changed n**,
  **Proposed changes n**, Add — under a 900px output (split view at 1440) these three fold into one **⋯ n** menu
  (checkable Changed and Proposed changes, then Add; its trigger is pressed while a filter is on, a cyan dot while
  something changed). With steps checked the bar is "n selected · **Mark Ready (k eligible)** · Clear" instead.
- **Details** of a selected item open in a 320px panel beside the table inside the output (Claude's side panel) when the
  output is ≥ 900px wide, below the table otherwise — only while an item is selected. Selecting an item shows the
  Roadmap view; a document chip shows Technical design; both open the output (`revealOutput`). "Ask in the
  Engineering chat" prefills the message box and brings the conversation back from full view.
- **Views** from fixed server rules (`Roadmap.readiness`): **Needs you** · **Held up** · **Building** · **All**
  (finished subtrees fold as "n done"). Held up is wider than "blocked": steps Build stopped on, and steps waiting on an
  unfinished dependency or a missing link; so it has its own name, and "blocked" (the chip, the sidebar) means only steps
  with a block marker. Search is a case-insensitive substring of titles. **Changed n** filters to
  items changed since you last looked; the table's foot then offers Mark all seen.
- **The tree is VS Code's Explorer** in 32px rows (Claude's list row; the Explorer's 22px would break the one-row-height
  rule and gained only density): no hairlines between rows, hover and selection as row backgrounds, then in the title
  cell **indent guides** (a 1px `--frame` line at the centre of each ancestor's 16px chevron slot, `--tree-indent`; the
  branch under the pointer — or the selection's — is lit in ink-3: an open parent lights its children's guide, any other
  row its parent's), the **chevron** slot (kept empty on steps so icons of a level align), the **file icon** (folders
  open/closed, steps by kind; see Themes), 6px, the **title tinted by state** like a git decoration — green Ready and
  Done, info In progress and In review, amber Blocked, ink-3 struck through Dropped, ink otherwise; a folder only when
  its whole branch is Done or Dropped (tinting every folder above a step in progress coloured most of the tree); a
  selected row's title is `--sel-ink`. Phases are 600, features 500. Keyboard behaviour is unchanged.
- **Columns:** Status (the decoration: its glyph in the state's colour, the word in ink-2; parents a bar and done/total) ·
  Gates **S D T** (✓ passed, ✗ missing in amber, – not needed; the missing pieces in the tooltip) · Blocked by (the first
  unfinished dependency +n, a `row` link; ⚠ amber when Ready but waiting) · Ticket (its phase; opens it in Build).
  Below 680px of table width Blocked by drops, below 520px Ticket.
- **Proposed changes** (agents' roadmap proposals, docs/ARCHITECTURE.md §6.8b): a member who is not its room's lead
  proposes one roadmap call. While any is pending the bar shows **Proposed changes n** (the word drops in an output under 900px, the width where the views fold to a select: at 1440 in split the word pushed Add out of the bar); it
  opens a band above the tree, one row per proposal — the change as one line written from the tool and its arguments by a
  fixed rule per tool (`roadmapProposals.ts proposalLine`: "Add step ‘X’ under ‘Y’", "Move ‘X’ to the top", "Set ‘X’ to
  Specified", "Link ‘X’ to the spec ‘Y’ › section", "Edit ‘X’: rename to ‘Z’", "Delete ‘X’"), who proposed it and when,
  the rationale, then **Accept** (the call runs as yours) and **Reject…** (a reason is required; the agent sees it). The
  list reloads with the roadmap (`roadmap.updated`).
- **Blocked steps** (Build stopped and waits for the owner: the item's `blocked` marker, docs/ORCHESTRATOR.md §2.2a;
  `planBlocked.ts`): the status cell shows an amber **! Blocked** in place of the status word (colour = state; amber =
  waits for you), its tooltip the reason, what clears it and the step's status. The Held up view includes them.
- Unseen = a cyan `--info` dot before the title. A checkbox per step (X); Mark Ready on several lists every refusal in
  the server's own words.
- **Details:** breadcrumb, title, ⋯ (Edit, Add child, Move up / down, **Move to…**, Mark Ready without approval…,
  Delete); Move to… opens a find-and-pick list (the Depends on picker) of the items at the current parent's level —
  the server's rule for owner and agents alike: an item moves only under a parent of the same level — and appends the
  item after the chosen parent's last child (not offered for phases; disabled with its reason when there is no other
  parent); a status control
  offering only owner-settable statuses; **Path to Ready** (one line per gate, each failing line with its fix) and
  **Mark Ready** (the page's strong action; secondary while steps are checked, since the bar's is then); Depends on
  (editable) and Blocks; History folded, Undo only where the server accepts it.
- **Blocked** (first section of a blocked step's details, its heading amber): "since <time>", the reason as a sentence,
  the CTO's text, then links — the ticket (opens it in Build), the CTO's message in the room (`openMessage`), the
  document section a spec issue is about — and the resolution, in **one answer form** (`BlockAnswer.tsx`, the Inbox's):
  the four options as radios, each saying what it needs and does; Clarify needs your text; Relax opens the item's
  current acceptance criteria as an editable list. With a question linked to the block, its **decision card** is
  answered right here (answering any linked question resolves the block; the question's text reads at 14/20 in the
  320px panel); only while the Inbox has not loaded it, **Answer in the Inbox** opens it there. Without one (a cancelled
  ticket) the same form without the card resolves it (**Resolve**, secondary; `POST /roadmap/items/:id/resolve-block`).
  A blocked Ready step has no "Back to …" button: it goes back only through its resolution.
- **Keys:** ↑↓ ← → Home End, Enter details, X check, R Mark Ready, N add, ⌥↑↓ reorder, / search, Esc — listed with the
  gates and marks under **How to read this** at the table's foot (no legend line always on).
- **Sidebar status:** the item count, "n to mark Ready", "n blocked" (steps with a block marker), Ready, building,
  done (`stageStatus.planLine`).

### Build: Tickets · Agents · CTO (`components/Build.tsx`, `components/build/*`, `styles/build.css`)
The header: `Build › <open ticket>`, the view tabs **Tickets · Agents · CTO** (plain amber counts: Build's "n to you",
open CTO questions), "● n agents working", the **Work mode** switch, the Run control (the same as on every page, words
kept), ⋯ — **Copy pull command** with "`main` is n commits ahead of your checkout" as its description (only while merged
work is not in the owner's checkout; a rare action, so it is in the menu), Build settings…, Budget…. Agents and CTO use
a `SplitView`. It is the most crowded header, so it folds by fixed **page** widths (`.build-head`, container queries), in
this order: the ticket's title truncates first; ≤ 1099px the tabs' counts go (the sidebar's Build row and the Inbox keep
them); ≤ 1023px the words "agents working" go (the tooltip keeps them; "● n" stays). Measured at 1100/1280/1440/1920
with and without a run (`check:layout`).
While Work mode is off, Build's empty states (no tickets; no workers) and the CTO's message area say **Work mode is
off**, what starts once it is on, and **Turn on** (`WorkModeOff` in `build/shared.tsx`).
- **Tickets** (default): the list on the left, 320px (`--panel-w`; Claude's panel, GitHub's tree), its filter in a 45px
  bar, grouped by fixed rules in `buildModel.ts` — **Tickets that need you**, **Running**, **Queued**, **Done** (13px labels on 32px
  rows, with counts). A row: state mark, title, then one line of facts — a Needs you row starts it with its status in
  amber beside the row's amber dot (Linear's status: **Awaiting merge**, **Needs answer**, **Input needed**, **Escalated
  to you**, **Agent failed** — the Inbox's kinds said as a status, `buildModel.NEED_WORD`), any other row with the active
  agent — then output n/3 and one time: since the last event ("event 6m ago", amber after 10 minutes, `STALE_AFTER_MS`;
  the agent's running time is in its tooltip). Whole items only: the first (status or agent) and the time never
  shrink, a middle item gives way with its own ellipsis (never a cut word).
  The "Tickets that need you" group is the list's one ticket count (G15: no separate needs row). With no ticket open
  the detail shows **Waiting for you · n** — the Inbox's Build items (`<InboxList stage="build" />`), which count Inbox
  items, not tickets, so the two numbers have different names; ✕ in a ticket's header or Esc returns to it. Filter by title
  substring; J / K next / previous ticket.
- **One ticket** (modelled on a pull request): GitHub's PR header in Linear's layout — the title (20/28, `--text-object`), status,
  **Run this ticket** (once it has an output: the product from this ticket's change, `ticket:<id>`, so you can try it
  before approving the merge; while it runs it shows the run's state and opens the Run panel), `2 / 7 ↑ ↓` (its place in
  the list's order, the same as J / K), ⋯ (Open in Plan, Resume, Revert merge… on a merged
  ticket), ✕ — then only the roadmap breadcrumb (`Roadmap › <step>`, opens it in Plan). The ticket's facts are
  labelled in **Summary › Details** (GitHub's PR sidebar, `.kv`): Kind, Documents (spec and design links), Attempt
  (`1 of 2 · output 1 of 3`), Branch and Ticket ID (whole, mono, click to copy like a commit hash — `CopyText`), Merged
  (by whom, as the commit). Ids and branch names appear nowhere else in owner-facing text. While anything waits, the
  **decision bar** (Conductor's status bar, `.tv-decide`) sits above the tabs: one 44px line per thing — the merge is
  GitHub's merge box: `● <state> · attempt · commit · size · Send back · <merge>`, then one 24px line per check,
  review and reason (`buildModel.mergeBox`: ✓ passed in ink-2; ● amber for waiting or for your approval; ✗ failed, by
  the server's reason code, with its own text). The state: **Waiting for Security** (a required reviewer or the checks
  have not run) with the secondary **Merge without waiting…**; **Merging is blocked** (something failed, red dot) with
  **Merge anyway…**; **Ready to merge** (only your approval is needed) with the green **Approve and merge**. Each asks to
  confirm and lists what your approval covers (the policy is unchanged: the owner's approval overrides the reasons
  shown). **Send back** opens the note it needs, with "Send back to the worker". Then `● The CTO asks … · Answer…`, `● Input needed … · Transcript · Reply…`, `● Escalated to you
  … · n attempts ▸ · Resume ticket`, `● Failed … · Transcript · Dismiss` (the Inbox's verbs). Details stay folded; the
  bar never takes more than half the ticket. Tabs (GitHub's PR tabs: 40px, 14px, the current one underlined, counts as
  grey pills; they scroll sideways inside their bar when narrow): **Summary** · **Changes n** (the current output's
  files) · **Reviews n** (one row per required reviewer, "not run" included, named by label: "ChatGPT reviewer",
  "Designer", "Security") · **Agents n** · **Log**. A ticket waiting for a merge decision opens on Changes. A merge card
  elsewhere offers **Reject** and the green **Approve merge** — or, while it waits for a reviewer or something failed,
  the merge box's state as its status and the secondary **Merge without waiting…** / **Merge anyway…**.
- **Changes** (`CodeDiff.tsx`, GitHub's "Files changed"): `git diff <base>...<commit>` — three-dot, against the merge
  base with the current base branch, so later merges never show as deletions. A 44px bar (output, commit, base, totals);
  the file tree (320px, 32px rows, files under their directory; choosing one opens it and scrolls to it) beside the
  files when the ticket is at least 960px wide (a container query: at 1920 yes, at 1440 and 1280 no); narrower, a
  **Files** toggle (the first control of the bar) opens it over the diff from the left, and picking a file closes it; each file's
  header is 44px and sticks while its diff scrolls (`overflow: clip` on the file keeps it sticky); diff rows are 24px
  of 12px mono (`--diff-row`, `--diff-head`). Protected files first; small text files open by default, others load
  when opened; reviewer findings sit under the line their explicit `file:line` names.
- **Agents** (Linear's list): the team table (or the Chart), capped at 1280px (`--page-w`), rows and the sticky header
  row 32px; a column shows only when all shown columns fit (Model from 118ch, Effort from 132ch). Row actions are the
  Inbox's buttons and verbs (G17): **Review merge**, **Reply…**, **Show ticket**, **Open**. An agent's transcript opens
  in a 50% reading panel (360–760px; hidden until an agent is chosen); the reply box shows for an agent waiting for
  input. Groups: Needs you · In progress · Done.
- **CTO**: the rooms' chat component — the same column, message box (To: CTO, Send), the CTO's role mark (Compass,
  `CTO_PERSON`) and the conversation map (`MapRail`, one segment for the whole thread). Your messages are boxes on the
  right, the CTO's plain text; status posts are marked "status update". Its questions sit inline as the shared
  **decision card** (`components/DecisionCard.tsx`, also in a ticket and the Inbox): a Card at the column's width,
  radius 12, padding 12/16, the asker's mark · "CTO asks" · time · what it blocks, the question, the options as radios
  (3:1 rings), a note and a secondary **Answer**; while open it has the amber inner edge. The "n open questions ·
  Answer" bar above the message box shows only for open questions whose card is off screen (measured on scroll and
  resize). The side panel (a 320px list panel, Claude's right panel) holds **Decisions · Notes**: 13px section labels
  with a + button (Record a decision, Add a note), one 32px row per decision (◆ when pinned) or note (its key and size)
  that opens in place (rationale, who decided, Pin / Revise; the note, Edit / Delete), the hint under the list, and
  folded **Replaced n** and **History**.
- **Chart overflow:** when the chart is wider than its card, "← n" and "n more columns →" buttons sit above it; n counts
  the column heads actually cut (measured on scroll and resize).

## Pages: app and project

### Inbox (`/p/<id>/inbox`, ⌥0, `components/Inbox.tsx`)
One list of explicit kinds from `GET /projects/:id/inbox` (`server/http/api-inbox.ts` lists the event that creates and
the event that clears each): chapter title, document version, design, knowledge, decision request, CTO question, worker
input, merge, escalation, failed agent, account. Grouped by stage (project-wide last), oldest first, with a stage filter.
Layout (Linear's Inbox): one list capped at `--page-w` (1280, GitHub's container). A row is two lines, 56px (8 + 20 + 2 +
18 + 8): a 136px kind column (a 16px Lucide icon, `KIND_ICON`, beside its label), then the title (14/20; agent-written
titles as inline Markdown) over "Stage › where · age · a second fact" (13/18, ink-3, one line, cut with …), then the
row's **one** inline action and Open — 24px secondary buttons. Where the action is going there (Reply…, Show ticket, Open
Accounts) it is also Open. Decisions and CTO questions are answered in place; proposed knowledge opens in place (Approve,
Edit, Reject — it has no other home). Below a 760px page the kind keeps only its icon; below 560 the actions go under the
text. Keys on the page (`web/src/inboxKeys.ts`, registry ids `inbox.*`; never in fields, dialogs, menus or lists): J / K
move the selection (the selection grey; the row takes focus), Enter opens, A presses the inline action. `InboxList {
stage?, emptyText?, exclude?, keys? }` embeds one stage's part (Build's "Waiting for you", Define's strip) without the keys.
Answers use the shared **decision card** (`DecisionCard.tsx`) for both kinds: an agent's decision request (the
recommended option chosen to start with, Dismiss beside Send answer) and the CTO's question. A question about a blocked
roadmap item (`block`, docs/ORCHESTRATOR.md §2.2a) lists the four resolutions, each saying what it needs and does:
**Clarify** needs your text (Answer stays disabled until it is written); **Relax** opens the item's **current acceptance
criteria as an editable list** (edit, add, remove rows; Restore the current list) and sends it as `acceptance`;
Change the approach and Drop need nothing more. The same card answers the question in Plan's Blocked section, and the same
form without the card resolves a block that has no question (`BlockAnswer.tsx`). A superseded question leaves the Inbox
and the CTO's conversation.
A room message the CTO posted from Build (`meta.specIssue`) carries the tag **Issue from Build** and "Open the roadmap
item"; the owner's Clarify answer in a room carries **Clarification for Build**.
The browser tab says `(n) Project · Assembly Line`.
**Scope** (the bar's segmented switch, remembered as `inbox.scope`): **This project** · **All projects** (`GET /inbox`, every
active project's Inbox computed by the same rules). In All projects a row's where starts with the project — its icon and
name, then `›` — and the counts are every project's. The inline action works in place where it acts by the item's own ids
(`ACTS_IN_PLACE`: confirm a title, approve a version or knowledge, answer a question, dismiss a failure); the others (a
design's approval sheet, a merge, a ticket, a setting) and Open switch to the item's project first. The sidebar's Inbox
count stays this project's; the project switcher shows each project's "n to you" (its own Inbox count, fetched when the
menu opens).
**Snooze and dismiss** (Linear's Inbox; `server/core/inboxMarks.ts`, migration 32): each row's ⋯ has **Snooze until** —
Later today (3 hours from now, offered only while that is still today), Tomorrow (9:00 AM), Next week (the next Monday,
9:00 AM), Pick a date… (that day, 9:00 AM) — each with when it returns (`snooze.ts`); a snoozed item leaves the list and
the counts and waits under the **Snoozed** tab (`?view=snoozed`, "until 9:41 PM") with **Unsnooze**, and returns at its
time. **Dismiss** is offered only where the fixed per-kind table allows it (`DISMISSABLE`): a failed agent (its own
Dismiss), an account and a budget notice; approvals (chapter titles, document and design versions, knowledge), merges,
escalations and questions an agent waits on (decisions, CTO questions, input needed) never. A mark lasts while its item
waits: once the item clears its mark is deleted, so the same item coming back is shown again.
**Where** is built from explicit fields, one separator (`›`): the item's stage, then its `where` segments from the server
— a chapter, a document version, a ticket, `Settings › Budgets`; a decision about a document section is
`Stage › document › section`, the section by its own heading title (looked up in the document's current text with
`findSection`, the rule agents' section paths resolve by; the stored path repeats the document's title heading and uses
`>`), and left out when that section no longer exists.

### Library (`/p/<id>/library`)
Knowledge (approved, proposed, rejected), every document with its versions, and sources — view tabs in the header.
Claude.ai's project page: a reading column of `--doc-w` (768) with the section's name as an h1 (24/32); rows are 32px
lists between hairlines. Knowledge titles are 14/500; a row has a kind tag only when its kind is not the one its heading
names (`KIND_GROUPS[].main`: no "Decision" tag under Decisions).

### Settings (`/settings/<tab>`, `components/Settings.tsx`)
Appearance, Themes, Accounts, Defaults, Budgets, Shortcuts and data — the page bar's view tabs. **Themes** (VS Code's):
Colour theme, File icon theme and Product icon theme as `SettingRow`s with segmented choices (the hint says what the
chosen one does), then a preview — a small Explorer tree of file icons and a row of product icons. Appearance keeps the
font, text size, spacing, density and motion; its Reset leaves the themes alone. ChatGPT's and Claude's settings:
one form column of `--doc-w` (768); sections are cards; each setting is a `SettingRow` — the label (and a one-line hint)
on the left, the control on the right, 48px, rows divided by hairlines; under a 560px page the control goes under its
label. Appearance's live preview sits under the controls; its code block scrolls inside it. Settings is app-wide, so its
breadcrumb has no project segment.

### Budgets (`components/Budgets.tsx`, `web/src/budgetModel.ts`)
Owner budgets (docs/ORCHESTRATOR.md §3.6), as `SettingRow`s (now in `ui/Display.tsx`). Each limit is **No limit | Limit**
(a two-way switch) and, for a limit, its amount (output tokens: a whole number; dollars: to the cent). Amounts show
**thousands separators** (2,000,000; $1,250.50) in the field and in text; the field accepts a number typed plain or
grouped by threes (two explicit forms; anything else is an error) and regroups it on blur; the API keeps plain numbers.
Every number is a server sum; dollars are only what OpenRouter reports, and the page says so.
- **Build settings › Budget** (per project): Today and Total rows (spent beside each: tokens with "n not reported",
  dollars with how many reports), "Total counted since" with **Reset total…**, and Work's state on top: within budget,
  a limit reached (nothing has tried to start yet), or **paused** (the open pause: which budget, spent of limit, since).
- **Settings › Budgets** (all projects): the daily limits for all projects, **Stop new Work at** (1–100%), **Stop
  discussion replies at** (Off | a percentage), one Save, and every project's state.
- Labels: the Inbox kind `budget` ("Budget", wallet icon; Open goes to the budget that stopped Work), the CTO's blocked
  reasons `plan_threshold` / `budget_exhausted`, and the ticket pause `budget_exhausted` ("paused: budget reached").
  Refetched on `budget.updated`.

### Usage (`/usage`, `components/Usage.tsx`)
Claude's usage page: plan cards with meters ("resets in …"), then **Work budgets**, then consumption charts and tables,
capped at `--page-w`; the bar's "Refresh all" sits 8px from the window's edge. Work budgets (`UsageBudgets`, the same
`GET /budgets` as Settings › Budgets): a `SettingRow` per project — today's spend of its daily limit ("60,740 of
2,000,000 output tokens", "· no limit"; dollars and totals when set), or why Work is paused — with its state (Within
budget / Limit reached / Paused) and **Edit budget…** (switches to the project and opens Build settings › Budget); then
**All projects** with **Edit limits…** (Settings › Budgets).

### URLs
A room's URL is its current chapter's (`/p/<id>/g/<room>/d/<chapter>`); `/p/<id>/define`, `/design`, `/plan[?stage=…]`,
`/inbox`, `/library`, `/build/<view>` (`/build/tickets/t/<ticket>`, `/build/agents/a/<agent>`, `/build/cto`); `/usage`,
`/settings/<tab>`. Old `/roadmap`, `/work` and Build tab URLs redirect (`/build/overview` and `/build/merges` →
Tickets, `/build/team` → Agents).
- **Known URLs are a fixed list** (`routes.ts` `isKnownPath`: the patterns above). Any other path shows the **not-found
  page** (`components/NotFound.tsx`: "There is no page at this address", the address in mono, Open <project> and Inbox);
  the remembered project loads quietly behind it. It never opens another page quietly.
- **A known kind of URL whose object is missing** goes to the nearest valid page with a toast that names what was missing,
  the URL replaced: a ticket (`/build/tickets/t/<id>`) → Tickets; an agent (`/build/agents/a/<id>`) → Agents; a project →
  the last project; a room that is not in the project → one of its rooms. Exact ids only.

## Copy
Every word follows `docs/COPY.md` (voice, sentence case, fixed verbs, counts as badges, the glossary and banned words).
