# Assembly Line design system

**Direction (owner, 2026-10-31): a calm professional tool** — Slack and Linear rather than a terminal costume. Usability
comes first; style serves reading and steering long conversations and reviewing their output. Inter for the interface
and chat, JetBrains Mono for code, IBM Plex Serif for documents; the sidebar and the page are two framed panels on a desk;
colour from real editor schemes. Components are our own small set on design tokens in plain CSS, with no UI library. The
earlier terminal direction (2026-10-30) and why it was replaced are in `docs/DESIGN-TERMINAL.md` (history only: nothing
in it is prescriptive any more).

## Brief
- **Subject:** a workspace where one founder runs a software project with AI agents through four stages — Define,
  Design, Plan, Build — and turns their conversations into approved specs, designs, roadmaps and merged code.
- **Audience:** one expert user, many hours a week, on a 13–15" MacBook (1440×900 and 1280×800 matter). Light and dark.
- **Primary job:** read and steer long technical conversations, review what the agents produce, and answer what waits
  for the owner — quickly and with confidence that what is shown is exact.

## Principles
1. **Each stage gets the layout its work needs; one shell makes them one product.** Every page is sidebar + `PageHeader`
   + body. A stage's output is the main surface on the left; its conversation (or details) is a docked column on the
   right (see Shell).
2. **One primary action per place.** Only it is filled (`--accent`); every other action is an outlined secondary button;
   links only navigate.
3. **Each colour means one thing** (see Colour roles). Status is a word with a small mark; the mark never carries
   meaning alone.
4. **One needs-you mark everywhere:** the amber dot or amber badge. `◐` means only "in progress".
5. **Navigation rows are rows, not underlined text.** Underline is for links inside prose and explicit link buttons.
6. **Explicit, never guessed.** Counts, statuses and groupings come from explicit server fields and fixed rules; the UI
   never parses free-form model text into structure (owner's hard rule).
7. **Plain, active copy** (`docs/COPY.md`): sentence case, verbs on buttons, errors say what happened and what to do.
8. **Quality floor:** visible accent focus, WCAG AA for every text role in all six palette variants, every control
   reachable by keyboard, works from 900px down, reduced motion respected.

## Stylesheets
`palettes.css` (generated colour) → `tokens.css` (derived tints, type, space, shape, motion, layout) → `base.css` (reset,
type, Markdown, spinner, typing dots) → `web/src/ui/ui.css` (component set) → `app.css` (shared screens: the
conversation, documents, knowledge, sources, usage, settings, Build's shared pieces) → `shell.css` (page header,
workspace, sidebar navigation, Inbox, Library, palette) → one file per stage body (`define.css`, `design.css`,
`plan.css`, `build.css`, plus `activity.css`). Components use tokens only; a one-off value needs a comment saying why.
`test/css-classes.test.ts` fails when a component sets a class no stylesheet defines; `test/spacing.test.ts` rejects raw
pixel margins, paddings and gaps.

## Colour

### Three schemes × light/dark, semantic roles only
Tokyo Night (default), Kanagawa and Catppuccin, each with a dark and a light variant (Settings › Appearance; "System"
follows macOS). `web/tools/palettes.mjs` generates `palettes.css` from the official palettes and verifies WCAG AA
(4.5:1) for every text role on canvas and surface, shading a colour that falls short by the smallest step (dark: toward
the variant's own foreground; light: toward black, keeping the hue). Regenerate with `node web/tools/palettes.mjs`;
never edit `palettes.css` by hand.

| Token | Use |
|---|---|
| `--desk` | behind the panels (the gaps around the sidebar and the page) |
| `--canvas` | the page and every panel's background |
| `--sidebar` | the sidebar (a step below the canvas in light modes; the canvas in dark modes) |
| `--surface`, `--surface-hover` | wells, code blocks, inactive areas; hover |
| `--line`, `--line-strong`, `--frame` | rules inside panels; control borders; panel, dialog and menu frames |
| `--ink`, `--ink-2`, `--ink-3` | primary, secondary and tertiary text (all ≥ 4.5:1) |
| `--accent`, `--accent-ink`, `--accent-2` | focus, the primary action, links, work in progress; text on accent; secondary accent |
| `--info` | unseen or changed since you looked |
| `--approved`, `--draft`, `--danger` | done or approved; needs you (amber); failed or destructive |
| `--draft-fill`, `--approved-fill`, `--danger-fill`, `--info-fill`, `--tint-pct` | the hues tints are mixed from, and how much |
| `--sel-bg`, `--sel-ink` | the selected row, tab or segment |
| `--syn-*` | code highlighting (keyword, string, number, function, type, comment, attr) |
| `--avatar-1…6`, `--avatar-N-name`, `--avatar-ink` | participant colours, their AA text variant, initials |
| `--series-1…4` | usage charts: Claude, ChatGPT, OpenRouter, fake |

**Tints** (`tokens.css`): `--approved-tint`, `--draft-tint`, `--info-tint`, `--danger-tint` mix the matching fill into the
canvas by `--tint-pct` (13% dark, 16% light); `--accent-tint` / `--accent-tint-2` mix the accent (12% / 20%); `--scrim`,
`--msg-hover`, `--msg-owner` are derived the same way. Participant colours appear only on avatars and names.

**Light modes** (`palettes.mjs` `LIGHT_SURFACES`): each scheme keeps its inks and accents but sits on a near-white canvas
(≈ #FBFBFC, with a trace of the scheme's hue: Tokyo Night cool, Kanagawa warm, Catppuccin neutral), the sidebar and
surfaces a step darker and the desk darker again; the selection is a 14% tint of the accent. Needs-you amber is one
orange-amber (`#C2620A`, shaded to `#A45309` by the AA check, which also checks it on its own tint and on the sidebar)
instead of the upstream olive/brown. Fills are saturated hues (`LIGHT_FILLS`), so draft, diff and status tints read as
amber, green and red on white. The light inks are a real ladder: ink ≈ 9:1, ink-2 ≈ 6.5:1, ink-3 ≈ 5:1 on the canvas.

### Colour roles
| Hue | Means | Examples |
|---|---|---|
| amber `--draft` | **needs you**: something waits for the owner | "n to you" badges, Inbox kinds, a merge to approve, a question, an unapproved draft or screen, a chapter to confirm, a limit warning |
| cyan `--info` | **unseen or changed** since you looked | Plan's changed-row dot, changed sections in the spec outline, `~` changed blocks in a diff |
| blue `--accent` | focus, links, the primary action; **work in progress** | spinners, running agents, In progress / In review |
| green `--approved` | done, approved, merged | |
| red `--danger` | failed, refused, destructive | |

`<mark>` (search hits) keeps the amber tint by convention. A count appears only where items wait for the owner (amber
badge) or as a neutral badge on a section; an unseen change is a cyan dot, never a count. `test/stages.test.ts` pins the
sidebar stage tones.

### Dimming: three ink levels, one rule
- `--ink`: what you read — titles, names, message and document text, item names in lists.
- `--ink-2`: what explains it — hints, labels, captions.
- `--ink-3`: machine facts that support but never lead — commit hashes, diff stats, times, attempt/output counters. Use
  `MetaLine tone="meta"` for such a run; a commit hash is always `CommitHash` (7 characters, full hash in the tooltip,
  click to copy).

## Type
- **Inter** (variable; 400, 500 buttons, 600 titles and emphasis): interface and chat (Settings › Appearance can choose
  another interface font, including monospaced ones, or a font installed on the Mac — checked by measuring, never
  matched to a similar font).
- **JetBrains Mono** (400, 400 italic, 700): code, ids and columns of figures; `--font-mono` is fixed whatever interface
  font is chosen. Ligatures off.
- **IBM Plex Serif** (400, 400 italic, 600): documents only. Headings carry no `#` marks.
- Bundled locally (`@fontsource*`, OFL); no network fetch. `font-synthesis: none` (no faux bold or italic).

| Role | Size / line height | Token |
|---|---|---|
| Micro (badges, avatar initials) | 11 / 16 | `--text-micro` |
| Small (metadata, hints, tabs) | 12 / 18 | `--text-small` |
| UI (controls, lists, titles) | 13 / 20 | `--text-ui` |
| Dialog and sheet titles | 15 | `--text-title` |
| Chat body (Prose) | 14 / 22, max `--reading-measure` (76ch) | `--text-chat` |
| Document body (serif) | 16 / 26, max 68ch; 15 / 24 in a column | `--text-doc`, `--text-doc-pane` |
| Document H1 / H2 / H3 (serif) | 22/30, 18/26, 16/26 | `--text-h1…h3` |
| Code / code small | 13 / 20, 12 / 18 | `--text-code`, `--text-code-sm` |

Text size, line spacing and density are owner settings (`--fs`, `--ls`, `--dn`). **Sentence case everywhere:** no all-caps
labels or tracked-out eyebrows, including group headings in lists. Tabular figures only for counters, badges, version
lists and number columns. Inline code in serif documents is scaled (`--code-inline-doc`).

**Prose** (`ui/Display.tsx` `Prose`) wraps every reading region — replies, knowledge bodies, wrap-up summaries, the CTO
chat: line height `--lh-prose`, one `--s-prose` gap between blocks and none between items of one list, measure
`--reading-measure`; inline code is marked only by a 1px tinted underline (`--code-inline-rule`), no filled chip;
headings drop the literal `##`. `InlineMarkdown` (`components/Markdown.tsx`) renders one line of an agent's Markdown
(a question used as a title) with the same parser, inline elements only.

## Space, shape, depth, density
| What | Value | Token |
|---|---|---|
| Horizontal spacing | whole `ch` (½ch only inside a control) | `--px-N`, `--gx-N`, `1ch`… |
| A panel's inner edge (header, content, composer) | 2ch (1ch below 900px) | `--pane-gutter` |
| Between and around the panels | 6px (1ch in Compact) | `--gap-pane`, `--frame-top` |
| Small gaps (a control and its hint) | quarter to half a row | `--s-1` … `--s-3` |
| Between sections | one row | `--s-4` |
| At the end of a scroll area | two rows | `--s-8` |
| Row heights | 22–34px | `--row-xs … --row-xl` |

- **Corners:** 10px panels, dialogs and cards (`--r-pane`); 6px controls, menus, code (`--r-control`); 8px message rows;
  badges are pills.
- **Depth:** 1px frames separate layers; hairlines divide rows and sections. Shadows only on floating layers: dialogs,
  the overlay column, the message action toolbar; menus carry a thin desk-coloured ring.
- **Density** (Settings › Appearance): **Comfortable** (default) or **Compact** — every line height one row
  (`--row-line`), whole-`ch` horizontal spacing, square corners, no spacing step ever zero (`test/ui-consistency.test.ts`).
  Text keeps its sizes; documents keep their serif measure.
- **Alignment:** one left edge per panel (header's first control, content, composer at `--pane-gutter`); every control
  in a header row is one height (`--row-xs`); headers never scroll sideways; shared geometry uses registered lengths
  (`@property --pane-gutter/--reading-measure/--box-w/--cell-w`), never `ch` across different font sizes.

## Layout and responsive rules
```
┌ sidebar ─────────────┐ ┌ page ──────────────────────────────────────────────────────────────────────┐
│ ◆ Learning Platform ▾│ │ 1 Define › Chapter 4 [Spec|Chat]          ● 2 replies  ▣  (PM TL ▾) [Close chapter… ▾] ⋯ │
│ ⌕ Search…        ⌘K  │ ├──────────────────────────────────────────────────┬─────────────────────────┤
│ ▣ Inbox            10│ │ main surface: the stage's output                 ┃ column: Chat · Chapter 4│
│ 1 Define    4 to you │ │ (spec, screens board, roadmap, tickets…)         ┃ conversation or details │
│ 2 Design    3 to you │ │                                                  ┃                         │
│ 3 Plan  2 to mark Ready│                                                  ┃ To: PM ▾ · Only when…   │
│ 4 Build     3 to you │ │                                                  ┃ [Message PM…]           │
│ ⌄ 3 past chapters    │ │                                                  ┃                         │
│ Library · Usage · Settings                                                 ┃                         │
└──────────────────────┘ └──────────────────────────────────────────────────┴─────────────────────────┘
```
Explicit window-width breakpoints; nothing is measured. The sidebar follows `web/src/layout.ts` (`sidebarMode`); a
stage's right column follows `ui/StageWorkspace.tsx` (`COLUMN.dockAt`).

| Window | Sidebar | A stage's right column |
|---|---|---|
| ≥ 1180px | 232px column | docked, resizable 360–720px, width and open state remembered per stage view |
| 900–1179px | 44px rail with counts (expands on hover or focus) | overlay from the right with a scrim, closed by default |
| < 900px | overlay (the page header shows a sidebar button) | overlay; the gutter drops to 1ch |

Esc closes an overlay. ⌥⌘1/2/3 focus the sidebar, the page and the right column; the panel holding keyboard focus gets
the accent frame.

## Components and roles (`web/src/ui/`)
One look per role, everywhere, enforced in code: screens reuse `web/src/ui` and never hand-write a `<button>`, a card,
a meter or an inline style (`test/ui-consistency.test.ts`; an exception carries a `ui-allow:` comment). A class used only
by JavaScript goes in `CLASS_HOOKS` (`test/css-classes.test.ts`) with its reason. If a screen needs something not listed
here, add it to `web/src/ui` and here first.

| Job | Component |
|---|---|
| An action | `Button` (`primary` / `secondary` / `danger` / `more`; `sm` / `md`; `pressed`, `loading`), `IconButton` (tooltip = label) |
| Navigation | `LinkButton`: `inline` (underlined accent: links in prose, explicit link buttons), `row` (an item's name in a list, table or tree: ink, hover background, no underline), `title` (strong, accent on hover), `block` (a quote, callout or chip with its own class); `wrap` to wrap with a sentence |
| A row in a list or tree | `RowButton` (`selected`, `current`, `expanded`) |
| A header or toolbar trigger | `Chip` (`inverse` for the "new messages" pill) |
| One choice among cards or compact rows | `OptionCard` (role=radio; `compact`) |
| Fields | `Field` (label, input, hint, error), `Checkbox`, `Switch`, `RadioGroup` (native radios drawn as a ring with a filled centre), `Segmented`, `Stepper`, `Select`, `MultiSelect`, `ComboboxPopup` |
| A view switch | `Segmented` (the chosen option on `--sel-bg`; a "to you" count as an amber badge, `.seg-count`) |
| Tabs | `Tabs` (selected on `--sel-bg`; counts as amber badges, unseen as a cyan dot) |
| A section heading | `SectionHeader` (title, count as a neutral badge, meta, actions); `.subhead` inside a section |
| A framed block | `Card` (title, `sub`, footer) in a `CardRow` |
| A status | `Status` (`draft`, `review`, `approved`, `error`, `neutral`, `progress`; see Status) |
| An agent's or ticket's state | `StateGlyph` (`st-<state>`; `claude` for Claude's star) |
| A table whose rows nest | `TreeTable` |
| An org-chart node / lanes | `ChartBox` (30ch × 3 lines, `tone`), `LaneGrid` |
| Details beside a view | `SidePane` + `useSidePane` (Build's Agents and Team) |
| A ticket's progress | `PhasePipeline` (work › checks › review › merge) |
| A gauge | `Meter` (`value`, `tone`, `size="sm"`): a solid rounded bar on a quiet track, a tick at the right end marking the limit |
| A chart colour | `SeriesSwatch` |
| A kind label | `Tag` (`warn`, `accent`, `info`) |
| A participant | `Avatar` (initials, or an explicit `label`: the CTO is "CTO"), `ParticipantName` |
| A count | `.count-badge` / `.section-h-count` (neutral pill); `.nav-count`, `.seg-count`, `.tab-count` (amber: "to you") |
| Facts on one line | `MetaLine` (`tone="meta"` for machine facts), `CommitHash` |
| Folding | `Twisty` (one chevron for everything that folds), `Collapsible` ("Show n more lines"), `HelpToggle` / `HelpPanel` / `HelpDisclosure` ("How to read this"; no legend is always on) |
| Empty or failed content | `EmptyState` (`inline`, `error`), `Banner` (`warn`, `danger`, `info`) |
| Dialogs | `Dialog` (and the sheet form), `confirmAction({ title, body, confirmLabel, danger })` |
| Overlays | `Menu`, `Popover`, `Submenu`, `Listbox`, `TooltipLayer` |
| The page frame | `PageHeader`, `HeaderActivity`, `StageWorkspace`, `ColumnToggle` (see Shell) |

### Buttons by role
| Role | Look | Use for | Examples |
|---|---|---|---|
| `primary` | filled accent | the one main action of a page, card or dialog | Approve v4 · Approve design… · Approve and merge · Answer · Save |
| `secondary` (default) | outlined on `--surface`; `pressed` for toggles | every other action, including row actions | Review changes · Edit · Open · Retry · Undo · Cancel · Copy pull command |
| `danger` | outlined, danger text | destroys or reverses something | Delete · Revert · Reject · Stop |
| `more` | chevron + text | shows or hides more of the same place (`aria-expanded` / `aria-pressed`) | Show all 8 · Show as table · Details |
| `LinkButton` | see above | navigation only, never an action | Show in chat · Open the design document · Transcript |

There is no ghost or link variant of `Button`. Dialog footers: secondary actions, then the primary last on the right.

### Overlays (`web/src/ui/overlay/`)
- Every panel (menu, popover, listbox) is portalled and anchored to its trigger (`position.ts`): `bottom-start/end`,
  `top-start/end`, flips and shifts to stay inside the viewport, follows scroll and resize, caps its height.
- Escape and outside clicks close and return focus to the trigger. Opening with the keyboard focuses the first (or the
  selected) item; opening with the mouse focuses the panel, so no item looks chosen.
- **Rows** (`.lb-row`): the active row (hover or keyboard) sits on `--sel-bg`; the chosen value has a trailing `✓`;
  danger items are last, after a separator; either every item in a menu has a description or none does.
- **Tooltip:** after 500ms of hover, immediately on keyboard focus; one line of small text on a dark chip; replaces
  `title` on interactive controls.
- **Dialog / sheet:** a raised window; a plain 15px title with a close button, the body, then the actions. No native
  `<select>`, `confirm()` or `title` tooltips remain.

## Status, marks and the needs-you vocabulary
- `Status` is a word with a small mark: **draft** and **review** (waits for you) an amber dot · **approved** `✓` ·
  **error** `✗` · **neutral** a hollow ring · **progress** the ring spinner. The word always carries the meaning.
- `StateGlyph`: running = the accent ring spinner (Claude Code agents and the CTO: Claude's star `✻`) · waiting for
  input `?` · attention (waits for you) amber dot · done `✓` · failed `✗` · stopped `■` · interrupted `!` · queued `·` · starting
  `◔` · CTO idle `◆`, asleep or off `◇`.
- **`◐` means only "in progress"** (roadmap status glyphs in `Roadmap.tsx`; the current step of `PhasePipeline`, whose
  other steps are done `✓`, waits for you amber `●`, not yet `○`).
- **One needs-you mark:** the amber dot (on a row or status) or the amber badge (a count). Design's screen states use it
  for "changed since approval" and "never approved" alike; the version text beside it tells them apart.
- **Words:** "Needs you" for sections and lists (the Inbox, Build's groups, the Define strip), "n to you" for counts,
  verbs on buttons (Approve, Confirm, Answer…, Review merge, Reply…).

## Motion
State changes only (≤ 120ms, `--t-fast`) plus two activity marks: the **ring spinner** (`.spinner`, a 0.85em
partial ring, 0.8s per turn; also the project's "working" mark) and the **typing dots** (`.typing`, three pulsing dots
while an agent writes). Claude's star (`ClaudeStar`) cycles its frames. Reduced motion (Settings › Appearance, or the
OS): the ring stands still, the dots hold at full strength, the star is still, `--t-fast` is 0.

## Accessibility
- Visible focus: 1px accent ring (`--focus-ring`) on every control; panels get the accent frame when focus is inside.
- Marks are pseudo-elements or `aria-hidden`; roles, names and keyboard paths never depend on them.
- Every new control has a keyboard path; shortcuts live in one registry (`web/src/shortcuts.ts`) and Settings ›
  Shortcuts and data lists them.
- AA contrast for every text role in all six variants, checked by `palettes.mjs` at generation.

## Shell

### PageHeader (`ui/PageHeader.tsx`)
```
1 Define › Chapter 4   [Spec|Chat]                 ● 2 replies   ▣  (PM TL ▾)  [Close chapter… ▾]  ⋯
```
- One header on every page, one row: `n Stage › object`, `meta`, the view switch, then (right) the stage's activity,
  its controls, its one primary action and ⋯. Pages are siblings: no back arrows (Inbox, Library, Usage and Settings
  use the same header). Narrow windows (< 900px) show a sidebar button first.
- **Names:** the stage as the sidebar says it (Define, Design, Plan, Build); the room's own name ("Product") is the
  title's tooltip. The object is what the page shows inside the stage: a chapter, a document, a ticket.
- **⋯ holds only this page's actions and settings.** A room's ⋯: Briefing, Repository ▸ (read-only, with its commit),
  Chat settings. Build's ⋯: Build settings. App settings live in Settings and the palette; the project menu holds
  projects, New project, Project settings and Archived projects.
- **One chapter control:** "Close chapter… ▾" holds Wrap up (summarise; the chapter stays open) and Close chapter (files
  it and starts the next; ⌥N).
- **Activity:** `HeaderActivity` — "● n replies" (rooms) or "● n agents working" (Build). In a room the activity line
  above the composer is the one Stop; the header adds Stop only when the conversation is not on screen.
- Props: `n`, `title`, `titleTip`, `object`, `objectTip`, `meta`, `views`, `activity`, `actions`, `primary`, `menu`,
  `menuLabel`. Container queries: < 640px the object and meta hide; < 520px the activity keeps only its dot.

### StageWorkspace (`ui/StageWorkspace.tsx`)
`id` (remembers width and open state per stage view, this browser), `main`, `column`, `columnLabel`, `columnHeader?`,
`defaultWidth?` (360–720, default 440), `defaultOpen?`, `mainLabel?`. Docked (≥ 1180px) the column resizes by drag or
from its focused handle (← → 16px, ⇧ 64px, Home/End, Enter hides, double-click resets) and collapses to a 28px rail;
below 1180px it is an overlay. `ColumnToggle { id, label }` is the header button for the same column;
`useWorkspaceColumn(id)` → `{ shown, setOpen, toggle, width }`.

### RoomConversation (`components/RoomConversation.tsx`)
`variant` ('full' | 'column'), `onProviders`, `welcome?`. Renders the open room's chapters, messages, activity line,
composer and chapter confirm bar. Header pieces are separate exports: `RoomParticipants { onSettings }`, `ChapterMenu`,
`roomMenuItems({ onBriefing, onSettings })`, `useRoomActivity()` (→ `{ count, stop }`), `useRoomShortcuts()` (⌥N).
- **One continuous scroll per room.** Past chapters come first as folded dividers:
  `⌄ <title> · <date> · <n> decisions · <Document> v<n> · <n> roadmap changes` (`chapters.ts dividerParts`; each part
  only when the records have it). Unfolded: the confirmed summary, then the messages, read-only. The current chapter's
  divider carries the day of its first message ("Chapter 4 · Today"); later day changes get their own divider.
- **Message rows (Slack-style):** a 32px avatar column; header (name in the participant's colour, "You" for the owner,
  role, `→ to`, time; model, effort and provenance on hover), body (`Prose`), footer. The whole row highlights on hover
  or focus; the owner's messages carry a soft accent tint, never right-aligned, never a bubble. Reply, Copy, Edit and
  resend, Retry float in a small toolbar over the row's top right. Replies longer than 24 lines are cut with "Show n
  more lines" (expanded replies remembered, `messageFooter.ts`).
- **Footer:** one wrapping row of change chips (`EditChip`, always one row: label cut with …, version never hidden;
  versions of one document merge into a range "v10 → v11"; mockup screens by document + screen; roadmap changes), then
  **Activity n**, pending hand-offs and states. A retried failure is one muted line linking to its retry through
  `meta.retriedAs`.
- **Activity line + composer:** who is replying, waiting or next (spinner; parts divided by thin rules) with Stop; the
  To: line holds the recipients and the reply mode ("Only when addressed", automatic up to n, "Until they settle";
  `MODE_LABEL` / `modeLabel` in `lib.ts`). Starters (`starters.ts`) only prefill the message box.
- **Confirm bar:** while a closed chapter waits, a bar above the message box (amber rule) says "Chapter n closed. <Lead>
  proposes “title”." with **Confirm**, **Edit…** and **Skip**.
- **Guests:** @suggestions list other rooms' agents as "guest from <Room>"; members and @all first.

### Sidebar (navigation only, `components/Sidebar.tsx`)
```
◆ Learning Platform ▾
⌕ Search…              ⌘K   ← the command palette
▣ Inbox                  10 ← amber badge: everything waiting for you (⌥0)
1 Define         4 to you   ← amber badge, opens the Inbox filtered to the stage
2 Design         3 to you
3 Plan     2 to mark Ready
4 Build          3 to you
⌄ 3 past chapters           ← the current stage's chapters, indented under a thin guide line
Library
Usage      Claude 5 h 41%   ← the live plan limit
Settings
```
- **One status per stage** (`stageStatus.ts`): if anything in the stage waits, the amber "n to you" badge (the Inbox's
  count; it opens the Inbox filtered to the stage); otherwise one neutral fact in `--ink-3`, at most 20 characters. An
  unapproved draft never reads "approved".
- **Chapters:** only the current stage's past chapters (newest first, 8 before "Show all n"), behind a fold row; the
  toggle is remembered per project and stage; a chapter waiting for its title says "to confirm" with the amber dot.
- Rail (900–1179px): stage numbers keep their counts; the Inbox keeps its badge. ⌥1–⌥4 switch stages.

### Inbox (`/p/<id>/inbox`, ⌥0, `components/Inbox.tsx`)
One list of explicit kinds from `GET /projects/:id/inbox` (`server/http/api-inbox.ts` lists the event that creates and
the event that clears each): chapter title, document version, design, knowledge, decision request, CTO question, worker
input, merge, escalation, failed agent, account. Grouped by stage (project-wide last), oldest first, with a stage filter.
A row: kind (amber), title (agent-written titles as inline Markdown), "Stage › where", age, a second fact, the one inline
action and Open. Decisions and CTO questions are answered in place. `InboxList { stage?, emptyText?, exclude? }` embeds
one stage's part (Build's "Needs you", Define's strip). The browser tab says `(n) Project · Assembly Line`.

### Library (`/p/<id>/library`)
Knowledge (approved, proposed, rejected), every document with its versions, and sources — a view switch in the header.

### Command palette (⌘K, `components/Palette.tsx`)
Go to stages and views, the Inbox, Library sections, Usage, Settings tabs, chapters, documents, screens, roadmap items,
tickets and projects; run commands (Wrap up, Close chapter, New project, Project settings, Work mode, light/dark).
Matching is a case-insensitive substring of each entry's name; sections keep a fixed order (no ranking). From three
characters it also lists chat messages containing the words (the server's full-text search). The active row is the
selection background.

## Stage bodies
Every stage puts its CSS in `web/src/styles/<stage>.css` (imported once in `main.tsx`). Rules: the main surface is the
stage's output, never a placeholder; one primary action per page; stage-specific settings in the page's ⋯. The old
side-pane tabs that other code still opens (`store.setRightTab`) route explicitly: Review → Inbox, Knowledge/Sources →
Library, Roadmap → Plan, Documents → the stage's document view.

The reference example is Define (`components/Chat.tsx → DefineRoom`):
```tsx
<main className="chat page-main" aria-label="Define">
  <RoomHeader stage="define" views={{ label: 'Define view', value: view, onChange: setDefineView,
    options: [{ value: 'spec', label: 'Spec' }, { value: 'chat', label: 'Chat' }] }}
    extra={view === 'spec' ? <ColumnToggle id="define" label="Conversation" /> : undefined} … />
  {view === 'chat'
    ? <RoomConversation variant="full" onProviders={onProviders} />
    : <StageWorkspace id="define" mainLabel="Spec" columnLabel="Conversation" defaultWidth={520}
        columnHeader={<><span className="ws-column-name">Chat</span><span className="ws-column-meta">Chapter 4</span></>}
        main={<SpecWorkspace />}
        column={<RoomConversation variant="column" onProviders={onProviders} welcome={<DefineWelcome />} />} />}
</main>
```

### Define: Spec · Chat (`components/Spec.tsx`, `styles/define.css`)
```
› Needs you  Do learners see … · Is partial credit …               (Define's Inbox items not shown elsewhere here)
Assessment engine spec ▾  ● Draft v4                                 Edit  ⋯
› 3 sections changed since v1 ▾                  Review changes  [Approve v4]   (sticky; only while unapproved)
Outline                 Assessment engine — specification
  Goals                 Goals …
  Data model        ●  ┃ Data model                                   Changed in v4
```
- The document is the room's document (`groups.document_id`), first in the switcher; ⋯ has "Use as this chat's
  document" for another one.
- Changed sections come only from the server's per-version records (`detail.changes`), matched to headings by exact
  path; `specSections.ts` cuts the text at its headings exactly as the server's `parseSections`. The outline shows when
  the main surface is ≥ 720px wide; the count menu lists the same sections at any width. Review changes is the exact
  block diff (`docDiff.ts`) with Undo per change.
- A message's document chip scrolls the spec to those sections and marks them briefly; it never swaps the surface for
  a diff.
- "Needs you" is `InboxList stage="define"` minus what the page shows in its own place (the shown document's version →
  the approval bar; the chapter title → the confirm bar while the column is open); folded to one line by default, no
  count (the sidebar has it).
- Documents (`components/Documents.tsx`) show one line: the title is the document picker, the status one fact from
  `docStatus`, Edit, Approve, ⋯ (Rename, New document, Version history, the approved version, export, restore); body serif.

### Design: Screens · Document · Chat (`components/design/*`, `styles/design.css`)
```
2 Design › Practice session design  v2 approved · 3 screens to approve  [Screens|Document|Chat]  ▣ (DE PM) [Close chapter…] [Approve design…] ⋯
┌ Screens 5 ────────┬ ▣ All screens 5           [Mobile|Tablet|Desktop] [50% ▾] ┬ [Chat · Chapter 4 | Notes 2] ┐
│ ● Question list v1│ ● Question list  v1 Approved   ● Question  v1 → v2 Changed │ messages …                    │
│ ● Question v1 → v2│ ┌─────────┐                    ┌─────────┐                 │                               │
│ Needs design 2    │ │ (frame) │                    │ (frame) │                 │ To: Designer · Only when…     │
│ Designed 0        │ └─────────┘                    └─────────┘                 │ [Message Designer…]           │
```
- **Screens** (default): the screens column (each screen's state from the latest approval set: green dot approved,
  amber dot changed or never approved; an accent dot = a version newer than you last opened; note-count badges), then
  the roadmap steps that **Need design** and are **Designed**. The main surface is the **board** (every screen as a live
  frame at one shared scale per device, 25–75%, remembered; frames load only while on screen), one **screen** (Fit or
  100%, versions ‹ v2 ›, click-through between screens) or **Compare** (two versions side by side). ▣ hides the screens
  list.
- **Document**: the screens table (each opens in Screens), then the design document (no Approve on the document line —
  the page has one). **Chat**: the conversation full width.
- The column has **Chat** and **Notes** tabs. A note is written on the open screen (version and device width recorded)
  and stays a draft until **Send to Designer**: one owner message whose text the app writes from the notes' fields.
- **Approve design…** (the page's primary action; also the Inbox's Review… and the palette) opens one sheet: the
  document version, every screen with its version change (Compare), unsent notes, and the linked roadmap steps with a
  **Mark Designed** checkbox each. The button says exactly what it approves ("Approve 3 screens"). Changed screens are
  approved without a new document version.
- Keys (never while typing): J/K screens, [ ] versions, 1–3 device, F Fit/100%, C Compare, N note, Esc back to the board.

### Plan: Roadmap · Chat (`components/Plan.tsx`, `styles/plan.css`)
```
3 Plan › Chapter 3  6/15 done  [Roadmap|Chat]                         ▣  (TL PM ▾)  [Close chapter… ▾]  ⋯
[Needs you 2|Blocked 3|Building 5|All]  ⌕ Search steps…  /     ● Changed 5  Add │ Details · Engineering chat · Technical design
☐ Item                              Status        S D T   Blocked by          Ticket │ Path to Ready …
▾ Assessment engine                 ▬▬▭▭▭ 2/8                                         │
  └ ▾ Scoring                       0/3                                               │
☐     ├ ● Score at submission       ○ Specified   ✓ ✓ –                               │
☐     └ ● Re-score job…             ○ Planned     ✓ – ✓   Score at submission         │
```
- **Roadmap**: the tree-table on the left; a `StageWorkspace` column (id `plan`) with **Details** (only while an item is
  selected), **Engineering chat** and **Technical design**. **Chat**: the Engineering room full width. `/p/<id>/plan`
  (and the old `/roadmap`) open it.
- **Views** from fixed server rules (`Roadmap.readiness`): **Needs you** · **Blocked** · **Building** · **All**
  (finished subtrees fold as "n done"). Search is a case-insensitive substring of titles. **Changed n** filters to
  items changed since you last looked, with Mark all seen.
- **Columns:** Status (glyph + word; parents a bar and done/total) · Gates **S D T** (✓ passed, ✗ missing in amber, –
  not needed; the missing pieces in the tooltip) · Blocked by (the first unfinished dependency +n, a `row` link; ⚠ amber
  when Ready but waiting) · Ticket (its phase; opens it in Build). Hierarchy is indentation with CSS-border connectors.
  Below 680px of table width Blocked by drops, below 520px Ticket.
- Unseen = a cyan `--info` dot before the title. A checkbox per step (X) and a selection bar "n selected · Mark Ready
  (k eligible) · Clear" that lists every refusal in the server's own words.
- **Details:** breadcrumb, title, ⋯ (Edit, Add child, Move, Mark Ready without approval…, Delete); a status control
  offering only owner-settable statuses; **Path to Ready** (one line per gate, each failing line with its fix) and
  **Mark Ready**; Depends on (editable) and Blocks; History folded, Undo only where the server accepts it.
- **Keys:** ↑↓ ← → Home End, Enter details, X check, R Mark Ready, N add, ⌥↑↓ reorder, / search, Esc.
- **Sidebar status:** "n to mark Ready", then "n blocked", then building (`stageStatus.planLine`).

### Build: Tickets · Agents · CTO (`components/Build.tsx`, `components/build/*`, `styles/build.css`)
The header: `4 Build › <open ticket>`, the view switch **Tickets · Agents · CTO** (amber badges: Build's "n to you",
open CTO questions), "● n agents working", "`main` is n commits ahead · Copy pull command" (only while merged work is
not in the owner's checkout), the **Work mode** switch, ⋯ Build settings.
- **Tickets** (default): the list on the left grouped by fixed rules in `buildModel.ts` — **Needs you**, **Running**,
  **Queued**, **Done** (sentence-case headings with count badges). A row: state mark, title, the one word that waits on
  you, then the active agent, output n/3, running time and time since the last event (amber after 10 minutes,
  `STALE_AFTER_MS`). The first row, "Needs you in Build", shows `<InboxList stage="build" />`. Filter by title substring;
  J / K next / previous ticket.
- **One ticket** (modelled on a pull request): title, status, ⋯ (Open in Plan, Resume, Revert merge… on a merged
  ticket), meta (attempt/output, roadmap item, spec and design links, branch, merged by). A **decision bar** pinned
  above the tabs while anything waits (the merge: reasons, a note required to **Send back**, **Approve and merge**; the
  CTO's question; a worker's request; an escalation; a failure). Tabs: **Summary** · **Changes** · **Reviews** (one row
  per required reviewer, "not run" included, named by label: "ChatGPT reviewer", "Designer", "Security") · **Agents** ·
  **Log**. A ticket waiting for a merge decision opens on Changes.
- **Changes** (`CodeDiff.tsx`): `git diff <base>...<commit>` — three-dot, against the merge base with the current base
  branch, so later merges never show as deletions. Protected files first; small text files open by default, others load
  when opened; reviewer findings sit under the line their explicit `file:line` names.
- **Agents**: the team table (or the Chart) full width in a `StageWorkspace`; an agent's transcript in the right
  column; the reply box shows for an agent waiting for input. Groups: Needs you · In progress · Done.
- **CTO**: the room's message anatomy (the CTO's avatar says "CTO"), status posts marked "status update", questions
  inline with an "n open questions · Answer" bar above the composer; **Decisions · Notes** in the right column.
- **Chart overflow:** when the chart is wider than its card, "← n" and "n more columns →" buttons sit above it; n counts
  the column heads actually cut (measured on scroll and resize).

### URLs
A room's URL is its current chapter's (`/p/<id>/g/<room>/d/<chapter>`); `/p/<id>/define`, `/design`, `/plan[?stage=…]`,
`/inbox`, `/library`, `/build/<view>` (`/build/tickets/t/<ticket>`, `/build/agents/a/<agent>`, `/build/cto`); `/usage`,
`/settings/<tab>`. Old `/roadmap`, `/work` and Build tab URLs redirect (`/build/overview` and `/build/merges` →
Tickets, `/build/team` → Agents).

## Copy
Every word follows `docs/COPY.md` (voice, sentence case, fixed verbs, counts as badges, the glossary and banned words).
