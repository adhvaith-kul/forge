# Assembly Line design system

**Direction (owner, 2026-11-01): a calm professional tool, modelled on Conductor** (the Mac app for running parallel
coding agents). Usability comes first; style serves reading and steering long conversations and reviewing their
output. From Conductor we took the layout (a sidebar and the page edge to edge, panes divided by one hairline), the
neutral palette where colour marks state only, Geist for everything, Lucide icons, the sidebar's organisation, the
message and message-box style, and a green action for "this is ready" (its Merge button). Components are our own small
set on design tokens in plain CSS, with no UI library. From ChatGPT's documents we took how a conversation shows its
output: closed, beside the chat, or in full view. Earlier directions are history only: the 2026-10-31 Slack/Inter
direction is superseded, and `docs/DESIGN-TERMINAL.md` records the 2026-10-30 terminal direction.

## Brief
- **Subject:** a workspace where one founder runs a software project with AI agents through four stages — Define,
  Design, Plan, Build — and turns their conversations into approved specs, designs, roadmaps and merged code.
- **Audience:** one expert user, many hours a week, on a 13–15" MacBook (1440×900 and 1280×800 matter). Light and dark.
- **Primary job:** read and steer long technical conversations, review what the agents produce, and answer what waits
  for the owner — quickly and with confidence that what is shown is exact.

## Principles
1. **Each stage gets the layout its work needs; one shell makes them one product.** Every page is sidebar + `PageHeader`
   + body. A room stage's body is its conversation with its output attached, in chat, split or full view; the owner
   chooses the view (see Shell).
2. **The interface is neutral; colour is for state.** Ink on canvas for everything you operate; green, amber, red and
   blue only say what state something is in (see Colour roles).
3. **One strong button per page, not per row.** The page's main action is the ink-filled `primary` or, for the one
   "this is ready" action, the green `positive`; every other action, including every row action, is an outlined
   secondary button; links only navigate.
4. **One needs-you colour, amber:** a plain amber number, an amber dot, or a 2px amber inner edge on a box that waits —
   never an amber-filled box. `◐` means only "in progress".
5. **Navigation rows are rows, not underlined text.** Underline is for links inside prose and explicit link buttons.
6. **Explicit, never guessed.** Counts, statuses and groupings come from explicit server fields and fixed rules; the UI
   never parses free-form model text into structure (owner's hard rule). Nothing moves on its own: the view changes only
   when the owner asks.
7. **Plain, active copy** (`docs/COPY.md`): sentence case, verbs on buttons, errors say what happened and what to do.
8. **Quality floor:** visible focus, WCAG AA for every text role in both modes, every control reachable by keyboard,
   works from 900px down, reduced motion respected.

## Stylesheets
`palettes.css` (generated colour) → `tokens.css` (derived tints, type, space, shape, motion, layout) → `base.css` (reset,
type, Markdown, spinner, typing dots) → `web/src/ui/ui.css` (component set) → `app.css` (the frame and shared screens:
the conversation, documents, knowledge, sources, usage, settings, Build's shared pieces) → `shell.css` (page header,
split view, chat layout, sidebar navigation, Inbox, Library, palette) → one file per stage body (`define.css`,
`design.css`, `plan.css`, `build.css`, plus `activity.css`). Components use tokens only; a one-off value needs a comment saying why.
`test/css-classes.test.ts` fails when a component sets a class no stylesheet defines; `test/spacing.test.ts` rejects raw
pixel margins, paddings and gaps.

## Colour

### One warm-neutral palette, dark and light
One palette in a dark and a light mode (Settings › Appearance: System, Light or Dark); colour schemes are not a
setting. Dark is a warm near-black canvas (`#13110F`) with the sidebar a step lighter and raised boxes lighter again;
light is a white canvas with an off-white sidebar (`#FBFBFA`) and surfaces a step darker (saturated fills, so tints read
as amber, green and red on white). `web/tools/palettes.mjs` generates `palettes.css` and verifies WCAG AA (4.5:1) for
every text role on canvas, sidebar, surface and hover (status words also on their own tint; the accent, never text, at
3:1), shading a colour that falls short in 2% steps and printing the change. Ink is ≈ 16:1 in both modes; ink-3 ≈ 5.6:1
(dark), 5.2:1 (light). Regenerate with `node web/tools/palettes.mjs`; never edit `palettes.css` by hand.

| Token | Use |
|---|---|
| `--canvas` | the page and every pane's background |
| `--sidebar` | the sidebar |
| `--desk` | equals `--canvas` (there are no gaps between panes); kept for the design board and the scrim mix |
| `--surface`, `--surface-hover` | wells, code blocks, the message box, secondary buttons; hover |
| `--sel-bg`, `--sel-ink` | the selected row, tab or segment (a neutral grey) |
| `--line`, `--line-strong`, `--frame` | hairlines inside panes; text buttons' borders and the sidebar edge; dialog, menu and focused-box frames |
| `--control-border` | the boundary of inputs, checkboxes, radios, switches, steppers and select triggers: 3:1 against canvas and surface (generated) |
| `--map-line` | the conversation map's ticks: 3:1 against the canvas (generated) |
| `--ink`, `--ink-2`, `--ink-3` | primary, secondary and tertiary text (all ≥ 4.5:1) |
| `--accent` | warm sand: the focus ring, the caret, the current tab's rule, work in progress. Never links, never the primary button |
| `--primary`, `--primary-ink` | the neutral primary button and Send: ink-coloured fill, canvas-coloured text |
| `--info` | unseen or changed since you looked |
| `--approved`, `--draft`, `--danger` | done or approved; needs you (amber); failed or destructive |
| `--approved-fill`, `--draft-fill`, `--danger-fill`, `--info-fill`, `--tint-pct` | the hues tints are mixed from, and how much |
| `--syn-*` | code highlighting (keyword, string, number, function, type, comment, attr) |
| `--avatar-1…6`, `--avatar-N-name` | participant colours and their AA text variant |
| `--mark-pct` | how much of a participant's colour tints its role mark (17% dark, 14% light; emitted by `palettes.mjs`) |
| `--series-1…4` | usage charts: Claude, ChatGPT, OpenRouter, fake |

**Derived** (`tokens.css`): `--approved-tint`, `--draft-tint`, `--info-tint`, `--danger-tint` mix the matching fill
into the canvas by `--tint-pct` (14% dark, 12% light). `--accent-tint` is the selection grey (`--sel-bg`) and
`--accent-tint-2` the hover surface, so a pressed or chosen control is neutral, not coloured. `--msg-owner` (your
messages) is the hover surface; `--msg-hover` is a 3% ink wash; `--scrim` mixes the desk. Participant colours appear
only on names, role marks and the To: chip's dots.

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
| sand `--accent` | focus, the caret, the current tab; **work in progress** | spinners, typing dots, running agents, In progress / In review |
| green `--approved` | done, approved, merged; the one "this is ready" button | Approve v4, Approve and merge |
| red `--danger` | failed, refused, destructive | |

How amber shows: as a plain number (`.nav-count`, `.seg-count`, the sidebar's stage count), an amber dot (`Status`),
an amber badge on a `Tabs` tab (`.tab-count`), or a 2px amber inner edge on a box that waits (an open CTO question
`.decision-card.is-open`, a waiting org-chart box `.chart-box.tone-attention`; merge reasons carry a 2px amber left
rule). A ticket's decision bar `.tv-decide` is Conductor's status bar: one line per thing that waits, each led by an amber
dot (red for a failure). The Inbox's kind labels are ink-3, not amber. `<mark>` (search hits) keeps the amber tint
by convention. An unseen change is a cyan dot, never a count. `test/stages.test.ts` pins the sidebar stage tones.

### Dimming: three ink levels, one rule
- `--ink`: what you read — titles, names, message and document text, item names in lists, links.
- `--ink-2`: what explains it — hints, labels, captions.
- `--ink-3`: machine facts that support but never lead — commit hashes, diff stats, times, attempt/output counters,
  section labels. Use `MetaLine tone="meta"` for such a run; a commit hash is always `CommitHash` (7 characters, full
  hash in the tooltip, click to copy).

## Type
- **Geist** (variable; 400, 500 buttons and names, 600 titles and emphasis): interface, chat **and documents**
  (`--font-ui`; `--font-doc` is `var(--font-ui)`). Headings carry no `#` marks.
- **Geist Mono** (variable): code, ids, versions and columns of figures (`--font-mono`), fixed whatever interface font
  is chosen. Ligatures and contextual alternates off in code (`--ff-code`).
- Both are bundled (`@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, imported in `web/src/main.tsx`);
  no network fetch. `font-synthesis: none` (no faux bold or italic).
- **Settings › Appearance offers one font choice** (`web/src/fonts.ts`, `web/src/theme.ts`): Geist (default), Inter,
  several monospace fonts (JetBrains Mono, IBM Plex Mono, Iosevka, Fira Code, Geist Mono, Commit Mono — loaded only when
  chosen, `fontLoaders.ts`), or a font installed on the Mac, used only after a check by measuring, never matched to a
  similar font. There is no separate document font. Settings saved by earlier versions with `palette` or `docFont` still
  load; those keys are dropped on read (`server/core/appSettings.ts`, `theme.ts normalize`; `test/settings.test.ts`).

| Role | Size / line height | Token |
|---|---|---|
| Micro (badges, stage numbers) | 11 / 16 | `--text-micro` |
| Small (metadata, hints, tabs) | 13 / 18 | `--text-small` |
| UI (controls, lists, titles) | 14 / 20 | `--text-ui` |
| Dialog and sheet titles | 16 | `--text-title` |
| Chat body (Prose) | 15 / 21 (Claude Code), max `--reading-measure` (676px, Claude Code's measure) | `--text-chat` |
| Document body | 16 / 26, max 68ch (`--measure-doc`); 15 / 24 in a pane | `--text-doc`, `--text-doc-pane` |
| Document H1 / H2 / H3 | 24/32, 20/28, 16/24 (ChatGPT's; text 16/26 in a 768px column) | `--text-h1…h3` |
| Code / code small | 13 / 20, 12 / 18 | `--text-code`, `--text-code-sm` |

Text size, line spacing and density are owner settings (`--fs`, `--ls`, `--dn`). **Sentence case everywhere:** no all-caps
labels or tracked-out eyebrows, including group headings in lists. Tabular figures only for counters, badges, version
lists and number columns. Inline code in documents is scaled (`--code-inline-doc`, .9em).

**Prose** (`ui/Display.tsx` `Prose`) wraps every reading region — replies, knowledge bodies, wrap-up summaries, the CTO
chat: line height `--lh-prose`, one `--s-prose` gap between blocks and none between items of one list, measure
`--reading-measure`. Chat type is Claude Code's: 15/21, blocks 0.75em apart, bold 600. Inline code is Claude Code's grey
chip (owner's decision 4): 13px mono on `--code-chip` (7.5% ink), radius `--r-code` (4px), padding 1px 4px — the old
tinted underline read as a link (G14). Headings drop the literal `##`. `InlineMarkdown` (`components/Markdown.tsx`) renders one line of an agent's Markdown
(a question used as a title) with the same parser, inline elements only.

### Icons
Lucide (`lucide-react` 1.59.0, ISC licence) at a 1.75 stroke. `web/src/ui/Icon.tsx` maps role names ("inbox", "send",
"expand", "column") to one Lucide icon each, so call sites name roles and one table decides the look. Icons are
decorative unless given a `label`; an unknown name draws an empty square of the same size.

## Space, shape, depth, density
| What | Value | Token |
|---|---|---|
| Horizontal spacing | whole `ch` (½ch only inside a control) | `--px-N`, `--gx-N`, `1ch`… |
| A pane's inner edge (header, content, message box) | 16px (Claude Code's panel inset); 8px below 900px | `--pane-gutter` |
| A bar's right inset (page header, output bar, side panel) | 8px (Claude Code) | `--s-2` |
| The document column; the full-view message box | 768px (ChatGPT) | `--doc-w` |
| Between the sidebar and the page, between panes | none: one hairline | — |
| An overlay's margin from the window edge | 6px (1ch in Compact) | `--gap-pane` |
| Small gaps (a control and its hint) | quarter to half a row | `--s-1` … `--s-3` |
| Between sections | one row | `--s-4` |
| At the end of a scroll area | two rows | `--s-8` |
| Row heights | 22–34px | `--row-xs … --row-xl` |

- **Corners:** 14px for the message box (`--r-box`, Claude Code's); 12px for dialogs (`--r-card`, Claude.ai's); 10px for
  cards, your messages, the Inbox list and boxes that wait (`--r-pane`); 8px for controls, rows, menus, chips and code
  (`--r-control`, Claude Code's); badges are pills.
- **Depth:** one hairline separates regions; shadows only on floating layers — dialogs, the overlay side panel, the
  message box floating in full view, the message action toolbar; menus carry a thin desk-coloured ring.
- **Density** (Settings › Appearance): **Comfortable** (default) or **Compact** — every line height one row
  (`--row-line`), whole-`ch` horizontal spacing, square controls and panels, no spacing step ever zero
  (`test/ui-consistency.test.ts`). Text keeps its sizes.
- **Alignment:** one left edge per pane (header's first control, content, message box at `--pane-gutter`); every control
  in a bar is one height, 28px (`--row`); headers never scroll sideways; shared geometry is px in registered lengths
  (`@property --pane-gutter/--reading-measure/--box-w/--cell-w`), never `ch` (it changes with the font size).
- **One column, two edges (conversations, A1–A7).** A conversation has one column box (`.conv-col`, inside the scroll
  area); the messages, cards, notices, the activity line, the confirm bar and the message box all take its width and
  set no width or side margin of their own. The activity line and the composer are its sticky footer (`.conv-foot`), so
  they share the scroll area's content box: a classic scrollbar narrows everything at once and can't shift the box
  against the text. Replies' left edge = the box's left edge; your messages' right edge = the box's right edge = the
  column's right edge. Placement is one container query on `.chat-area`: ≥ 780px (676 + 2 × 16 gutter + 2 × 28 rail,
  plus 16 for a classic scrollbar) the column is 676px and centred with the map's rail a gutter to its right;
  narrower, it starts at the 16px gutter and ends at the rail (or 16px from the edge without a map). In full view the
  floating box takes the document's column (`--doc-w`, centred; the chat and the document scroll areas both reserve a
  stable scrollbar gutter). **`npm run check:layout`** proves it (below).

## Layout and responsive rules
```
┌ sidebar ─────────┬ page ─────────────────────────────────────────────────────────────────┐
│ ◆ Assembly Line ⌕◧│ ◆ Project ▾ / Stage / Chapter n ▾  meta   activity controls action ⋯ │
│ Inbox · Search   ├────────────────────────────┬──────────────────────────────────────────┤
│ Library          │ the conversation           │ output bar: Screens  Document      ⤢  ✕  │
│ Stages  1–4      │                            │ the output (≈ 62%, resizable)            │
│ Past chapters    │ ╭ message box ───────────╮ │                                          │
│ Usage         ⚙  │ ╰ To: PM ▾ · mode    [↑] ╯ │                                          │
└──────────────────┴────────────────────────────┴──────────────────────────────────────────┘
```
The sidebar and the page sit edge to edge with one hairline between them (`app.css` `.app`, `.sidebar`); there are no
desk gaps and no frame around the pane that holds focus. Explicit window-width breakpoints; nothing is measured. The
sidebar follows `web/src/layout.ts` (`sidebarMode`); a room's output follows `ui/ChatLayout.tsx`
(`CHAT_SPLIT.splitAt`), Build's side panel `ui/SplitView.tsx` (`SPLIT_VIEW.dockAt`).

| Window | Sidebar | A room's output (ChatLayout) | Build's side panel (SplitView) |
|---|---|---|---|
| ≥ 1180px | 288px column (Claude Code), drag its edge for 240–400px; collapsible | chat, split or full view; in split 45–75% of the width (chat ≥ 360px, output ≥ 420px) | docked on the right: a reading panel (a transcript) 50% within 360–760px and 25–62% (the main area keeps at least 480px); a list panel (Decisions · Notes) 320px; can be hidden |
| 900–1179px | 44px rail with stage numbers and counts (expands on hover or focus); collapsible | split shows as full view | overlay from the right (up to 480px) with a scrim, closed by default |
| < 900px | overlay (the page header shows a sidebar button) | as above | overlay |

The sidebar's width and collapsed state are one remembered preference (`al.sidebar`, `layout.ts` `parseSidebar`:
whole px clamped to 240–400, anything malformed → 288 and shown). Collapse — the app row's button or ⌘B — removes the
sidebar column in the full and rail modes; the page header then shows a sidebar button first. The overlay (< 900px) is
never "collapsed": it is closed until opened (the same button or ⌘B).
Esc closes an overlay. ⌥⌘1/2/3 focus the sidebar, the page (the conversation or Build's main area) and the right pane
(the output or the side panel).

## Components and roles (`web/src/ui/`)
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
| A view switch | `Segmented`: borderless text options, the chosen one on `--sel-bg` (`ui.css .segmented`); in a `PageHeader` drawn as underlined tabs. A count after an option is `.seg-count`, a plain amber number |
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
- **Tooltip:** after 500ms of hover, immediately on keyboard focus; one line of small text on a dark chip; replaces
  `title` on interactive controls. Options on the element: `data-tip-placement`, `data-tip-delay` (ms), and lines
  separated by "\n" (each one row cut with …, the first a step dimmer — the conversation map's ticks).
- **Dialog / sheet:** a raised window (radius 12, Claude.ai's); a plain title with a close button, the body, then the
  actions. No native `<select>`, `confirm()` or `title` tooltips remain.
- **Toasts** (`toast()` in the store, `Toast`): dark chips stacked at the bottom-right, 16px from the edges, at most
  360px wide, newest at the bottom, at most three (the oldest leaves first; Linear's and Vercel's); each leaves after
  5s; the same message is not stacked twice. On a page with a conversation the stack sits 16px above the message box's
  measured top (`--toast-bottom`, set by ChatLayout), so a toast never covers it.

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
- Visible focus: a 2px sand ring 1px off the control (`--focus-ring`, `:focus-visible` only; WCAG 2.2 focus appearance)
  on every control; rows (`RowButton`) draw it 2px inside, since they sit flush in clipped lists, and focused rows in
  Plan's table get a 2px inset ring.
  Panes get no frame.
- Marks are pseudo-elements or `aria-hidden`; roles, names and keyboard paths never depend on them.
- Every new control has a keyboard path; shortcuts live in one registry (`web/src/shortcuts.ts`) and Settings ›
  Shortcuts and data lists them.
- AA contrast for every text role in both modes, checked by `palettes.mjs` at generation; 3:1 for control boundaries
  (`--control-border`) and the map's ticks (`--map-line`), generated and reported the same way.
- **Geometry check** (`npm run check:layout`, `scripts/check-layout.mjs`): rebuilds `web/dist`, starts the offline
  playground on a spare port, and measures with headless Chrome at 1280/1440/1920 × chat/split/full view × dark/light,
  with overlay (0px) and forced classic (15px) scrollbars, in Define, Design, Plan and the CTO. It asserts, to ≤ 0.5px:
  messages, activity line and box share the column's edges; replies' left = box left; your messages' right = box right;
  Send inside the box and the row under it within the box's edges; the conversation's content starts ≤ 90px from the
  top; the map's rail never overlaps the column (16px from a centred one); full view's box = the document's column.
  `SHOTS=<dir>` saves a screenshot per case; `SKIP_BUILD=1` measures the existing build.

## Shell

### PageHeader (`ui/PageHeader.tsx`, `shell.css`)
```
◆ Learning Platform ▾ / Build / Score at submission   Tickets 2  Agents  CTO 1     ● 3 agents working   Work mode ●   ⋯
                                                      ‾‾‾‾‾‾‾ 2px sand rule
```
- One top bar on every page (Claude Code's: 45px with its hairline, 8px insets at both ends, every control 28px): the
  breadcrumb, `meta`, the view tabs, then (right) the stage's activity, its controls, its one strong action, the Run
  control (see Run) and ⋯.
  Pages are siblings: no back arrows (Inbox, Library, Usage and Settings use the same header). When the sidebar is
  hidden (collapsed, or a window < 900px) a sidebar button comes first.
- **Breadcrumb** (Claude.ai's "Projects / Name ▾"): `◆ Project ▾ / Stage / Object`. The project segment is the project
  switcher (projects ⌃1–⌃9, Find a project…, New project…, Project settings…, Archived projects); the app provides it
  through `ProjectCrumbSlot`, and app-wide pages (Settings, Usage) have none. The page segment is plain (the page's
  `h1`). The object is what the page shows inside it — in a room, `Chapter n ▾` with the chapter's actions. Segments
  with a menu are `CrumbButton`s (28px, 14px, radius 8, quiet until hovered); every segment has 8px of side padding,
  so the first segment's text sits on the 16px gutter. Below a 900px **page** width (container query) the object hides
  and the project shows its mark only.
- **View tabs** are a `Segmented` drawn as underlined text: the options in ink-3, the current one in ink with a 2px sand
  rule on the header's bottom edge. A count after a tab is a plain amber number (`.seg-count`). Room stages have no
  view tabs here: their output's views sit in the output's bar (see ChatLayout); in chat view the header holds Open.
- **Names:** the stage as the sidebar says it; the room's own name ("Product") is the title's tooltip. The object is a
  chapter or a ticket. The stage number (`n`) goes to the title's tooltip only.
- **⋯ holds only this page's actions and settings.** A room's ⋯: Briefing, Repository ▸ (read-only, with its commit),
  Chat settings. Build's ⋯: Build settings. App settings live in Settings and the palette; the project menu holds
  projects, New project, Project settings and Archived projects.
- **One chapter control:** the breadcrumb's `Chapter n ▾` (`ChapterCrumb`) holds Wrap up (summarise; the chapter stays
  open) and Close chapter… (files it and starts the next; ⌥N). Chapters have no rename (their title is proposed and
  confirmed when they close). A chapter that can no longer be closed shows as plain text.
- **Activity:** `HeaderActivity` — "● n replies" (rooms) or "● n agents working" (Build). In a room the activity line
  above the message box is the one Stop; the header adds Stop only when the conversation is not on screen.
- **Settings** puts its sections (Appearance, Accounts, Defaults, Shortcuts and data) in the bar's view tabs, like the
  Library and Build.
- Props: `n`, `title`, `titleTip`, `object`, `objectTip`, `meta`, `views`, `activity`, `actions`, `primary`, `menu`,
  `menuLabel`. Container queries: < 640px the object and meta hide; < 520px the activity keeps only its dot.

### ChatLayout (`ui/ChatLayout.tsx`, `shell.css`, `web/src/chatLayouts.ts`)
A room stage's conversation with its output attached (Define, Design, Plan), modelled on ChatGPT's documents. Three
views (`ChatView`):
- **chat:** the conversation full width, its reading column centred; the output is closed.
- **split:** the conversation on the left, the output on the right at ≈ 62% (the golden ratio), resizable 45–75% by
  drag or from the focused handle (← → 2%, ⇧ 8%, Home/End; double-click resets); the chat keeps ≥ 360px, the output
  ≥ 420px.
- **output** (full view): the output alone. The conversation stays in the tree, invisible and click-through, except its
  message box, which floats at the bottom in the document's column (768px, centred; on the canvas, so the document
  doesn't show through the row under it).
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
  views inline from 900px, else a `View: … ▾` select; under 680px Notes and Changed keep only icon and count). A document
  that is a stage's output (DocumentsTab) puts its title line in the bar too (`useInOutput()`). The conversation has no bar.
- **Chrome budget:** an output's content starts ≤ 90px from the window's top (page bar 45 + output bar 45), in split and
  full view (`npm run check:layout` measures it, the bar's fit and the strong-button count).
- **Toasts and full view:** ChatLayout measures the message box; the toast stack sits 16px above its top
  (`--toast-bottom` on the root), and in full view each output's scroll area ends with the box's height plus 32px
  (`--cl-foot`), so the last lines scroll clear of the floating box.
- **No remount:** both panes keep their place in the React tree and CSS grid areas place them, so scroll positions and a
  half-written message survive a change of view. The view and the split are remembered per id (localStorage
  `al.chat.<id>`); every stage starts in chat view (the owner's choice).
- **Room stages** (`chatLayouts.ts` `CHAT_LAYOUTS`): `revealOutput(stage)` (a document chip, the Inbox, a link: chat →
  split), `revealConversation(stage)` (full view → split), `reviewOutput(stage)` (a deliberate review — "Review changes"
  in Define — opens full view). `useChatView(id)` shares the state.
- Props: `id`, `conversation`, `output`, `outputLabel` (names the pane and its buttons), `outputBar?`, `outputActions?`,
  `className?`.
  CSS: `.cl` with `.is-chat | .is-split | .is-output`, `.cl-chat`, `.cl-output`, `.cl-bar`; `.pane-title` for a plain
  name in a bar; `.doc-scroll` for a document filling a pane.

### Run (`components/Run.tsx`, `web/src/runModel.ts`, `web/src/runStore.ts`, `styles/run.css`)
Run the product (docs/ARCHITECTURE.md §9a; Conductor's Run panel). Nothing is guessed: the configuration is the owner's,
or an agent's proposal the owner accepted.
- **Run control**: the page header's last control before ⋯ on every project page (`HeaderEndSlot`, provided by the app;
  not on Settings or Usage). Idle: `▶ Run` (starts Main; with no configuration it opens Set up; a draft-coloured dot when
  an agent proposed one) and a terminal button for the panel. Setting up / starting: `○ Starting…` · ■. Running:
  `● Running` (opens the panel) · `Open ↗` (the address, a new tab) · ■ Stop. Failed: `Failed` in the danger colour, the
  error as its tooltip; it opens the panel. Which run the header shows (fixed): Main, unless Main is not in progress
  and not failed while a ticket's run is in progress.
- **Run panel**: a right-side sheet with the reading panel's look and bounds (45px header with 8px insets; 50% of the
  window within 360–760px; Esc or the scrim closes it): the target (Main or a ticket), its state and commit, Start /
  Stop / Restart with "Run setup first", the address with Open, the error of a failed run, then the **live log** (Geist
  Mono 12/18 on the surface; stdout in ink, stderr in the danger colour, the app's own lines in ink-3; it follows new
  lines while its bottom is within 24px of view and stays put when you scroll up; the page keeps the newest 2,000 lines,
  `LOG_LINES_MAX`), then the **run configuration** (label/value rows, Edit). The form has one field per configuration
  field: Command and Setup as **one argument per line** (a line is an argument; nothing is split or unquoted), Folder,
  Address, Environment as NAME / value rows, Health check address, and the two time limits; the server's refusal shows
  inline above Save ("Not saved: …").
- **No configuration**: an empty state that explains it and offers Set up…; an agent's open proposal shows under it
  readably with **Don't use it** / **Use this run configuration** (the decision's two options). Proposals also reach the
  Inbox as decision items; their card shows the same configuration rows above the options.

### Budgets (`components/Budgets.tsx`, `web/src/budgetModel.ts`)
Owner budgets (docs/ORCHESTRATOR.md §3.6), as `SettingRow`s (now in `ui/Display.tsx`). Each limit is **No limit | Limit**
(a two-way switch) and, for a limit, its amount (output tokens: a whole number; dollars: to the cent). Every number is a
server sum; dollars are only what OpenRouter reports, and the page says so.
- **Build settings › Budget** (per project): Today and Total rows (spent beside each: tokens with "n not reported",
  dollars with how many reports), "Total counted since" with **Reset total…**, and Work's state on top: within budget,
  a limit reached (nothing has tried to start yet), or **paused** (the open pause: which budget, spent of limit, since).
- **Settings › Budgets** (all projects): the daily limits for all projects, **Stop new Work at** (1–100%), **Stop
  discussion replies at** (Off | a percentage), one Save, and every project's state.
- Labels: the Inbox kind `budget` ("Budget", wallet icon; Open goes to the budget that stopped Work), the CTO's blocked
  reasons `plan_threshold` / `budget_exhausted`, and the ticket pause `budget_exhausted` ("paused: budget reached").
  Refetched on `budget.updated`.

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
bar, all in one column (Space → One column, two edges); the CTO's conversation (`build/Cto.tsx`) uses the same
`.chat-area › .chat-scroll › .conv-col › .chat-inner + .conv-foot` structure. Header pieces are separate exports: `RoomParticipants { onSettings }`, `ChapterMenu`,
`roomMenuItems({ onBriefing, onSettings })`, `useRoomActivity()` (→ `{ count, stop }`), `useRoomShortcuts()` (⌥N).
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
- **Message box** (`components/Composer.tsx`, `app.css` composer block; Claude Code's): a one-line box (`--r-box`,
  14px, padding 8, 44px tall, on `--surface-hover`: `--surface` was only 1.13:1 against the canvas) with the text and a 28px square **Send** inside on the right (ink fill
  when there is text); it grows to twelve lines with Send at the bottom right. **Under the box**, a 28px row aligned to
  its edges: on the left **To:** (recipients, a chip that opens the picker) · the reply mode ("Only when addressed",
  automatic up to n, "Until they settle"; `MODE_LABEL` / `modeLabel` in `lib.ts`); on the right **New topic** (when
  given) and a help button (shortcuts and commands). The row never overflows: the composer is a container and the row
  folds at fixed widths, in this order — < 360px help hides; < 300px the mode keeps only its icon; < 240px the names
  become a count ("To: 2 ▾") — and it wraps rather than overflow. Reply, edit, refused and confirm notices sit as bars
  above the box, at the column's width; a bar's text wraps (never cut with …) and its buttons move under the text as
  one group when the column is narrow (G19). Starters (`starters.ts`) only prefill it.
- **Confirm bar:** while a closed chapter waits, a bar above the message box (amber border) says "Chapter n closed.
  <Lead> proposes “title”." with **Confirm**, **Edit…** and **Skip** — all secondary: the page's one strong button is
  the stage's own action (G8).
- **Guests:** @suggestions list other rooms' agents as "guest from <Room>"; members and @all first.
- **Conversation map** (`components/ConversationMap.tsx`, `conversationMap.ts`, `shell.css`; Conductor's size): a 28px
  rail beside the column — a 16px gutter to the right of a centred column, or in the pane's right gutter (just left of
  the scrollbar) when the column is left-anchored (Space → One column, two edges); it never covers text. **One tick per message you sent** (`authorKind === 'owner'`, notices excluded) across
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
  opens the Inbox filtered to the stage; otherwise one neutral fact in `--ink-3`, never coloured — Plan's "2 to mark
  Ready" included (marking Ready is not an Inbox item). An unapproved draft never reads "approved".
- The project switcher is not here: it is the top bar's first breadcrumb segment.
- **Past chapters:** only the current stage's (newest first, 8 before "Show all n"), behind a fold row; the toggle is
  remembered per project and stage; a chapter waiting for its title says "to confirm" with the amber dot.
- The current row sits on the selection grey. Rail (900–1179px): icons, stage numbers and counts. ⌥1–⌥4 switch stages.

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
Change the approach and Drop need nothing more. A superseded question leaves the Inbox and the CTO's conversation.
A room message the CTO posted from Build (`meta.specIssue`) carries the tag **Issue from Build** and "Open the roadmap
item"; the owner's Clarify answer in a room carries **Clarification for Build**.
The browser tab says `(n) Project · Assembly Line`.

### Library (`/p/<id>/library`)
Knowledge (approved, proposed, rejected), every document with its versions, and sources — view tabs in the header.
Claude.ai's project page: a reading column of `--doc-w` (768) with the section's name as an h1 (24/32); rows are 32px
lists between hairlines. Knowledge titles are 14/500; a row has a kind tag only when its kind is not the one its heading
names (`KIND_GROUPS[].main`: no "Decision" tag under Decisions).

### Settings (`/settings/<tab>`, `components/Settings.tsx`: Appearance, Accounts, Defaults, Budgets, Shortcuts and data)
ChatGPT's and Claude's settings: one form column of `--doc-w` (768); sections are cards; each setting is a `SettingRow` —
the label (and a one-line hint) on the left, the control on the right, 48px, rows divided by hairlines; under a 560px page
the control goes under its label. Appearance's live preview sits under the controls; its code block scrolls inside it.

### Usage (`/usage`, `components/Usage.tsx`)
Claude's usage page: plan cards with meters ("resets in …"), then consumption charts and tables, capped at `--page-w`.

### Command palette (⌘K, `components/Palette.tsx`)
Go to stages and views, the Inbox, Library sections, Usage, Settings tabs, chapters, documents, screens, roadmap items,
tickets and projects; run commands (Wrap up, Close chapter, New project, Project settings, Work mode, light/dark).
Matching is a case-insensitive substring of each entry's name; sections keep a fixed order (no ranking). From three
characters it also lists chat messages containing the words (the server's full-text search). Look (Claude.ai's search
dialog, Linear's ⌘K): a 640px `Dialog` with no title bar (`bare`) at 12vh from the top, so it does not jump; one bare 48px
input with a search icon, a hairline, 32px rows with a 16px icon slot (empty where an entry has none, so names form one
column) under fixed section labels, and a one-line key hint. The active row is the selection background.

### Empty states
Lists (Linear): `EmptyState inline` is one ink-2 line — the title, then the text — and at most one action beside it.
Rooms (ChatGPT's new chat): the welcome card in the column; agents are one line each in fixed columns (mark · name · role
cut with … · model), the role dropping first in a narrow card (G22); starters are one-line pill chips (`.starters`, the
same class wherever a room places them, e.g. under the message box).

## Stage bodies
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
Assessment engine spec ▾  ● Draft v4  3 changed ▾                 Review changes  [Approve v4]  ⋯  ⤢  ✕
Outline                 Assessment engine — specification
  Goals                 Goals …
  Data model        ●  ┃ Data model                                   Changed in v4
```
- The document is the room's document (`groups.document_id`), first in the switcher; ⋯ has Edit, Rename, New document,
  "Use as this chat's document" for another one, history, export, restore. **Approve vN** is the green `positive`
  button and the page's one strong action; in chat view the header's chip says `Spec v4 · Draft ●`.
- Changed sections come only from the server's per-version records (`detail.changes`), matched to headings by exact
  path; `specSections.ts` cuts the text at its headings exactly as the server's `parseSections`. The outline shows when
  the spec's pane is ≥ 720px wide; "n changed ▾" lists the same sections at any width. **Review changes** is the exact
  block diff (`docDiff.ts`) with Undo per change, and opens the spec in full view (`reviewOutput`).
- A message's document chip opens the spec beside the chat (`revealOutput`: chat → split), scrolls it to those sections
  and marks them briefly; it never replaces the spec with a diff.
- What else waits for the owner in Define is answered where it was asked (decision cards in the chat, the chapter's
  confirm bar) and counted in the sidebar and the Inbox — not repeated over the spec.
- Documents (`components/Documents.tsx`) show one line: the title is the document picker, the status one fact from
  `docStatus`, Edit, Approve, ⋯ (Rename, New document, Version history, the approved version, export, restore). Inside a
  stage's output that line is part of the output's bar (Design's Document, Plan's Technical design).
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
  then the roadmap steps that **Need design** and are **Designed**. The main area is the **board** (every screen as a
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
◆ Learning Platform ▾ / Plan / Chapter 3 ▾  6/15 done                                     (TL PM ▾)  ⋯
Roadmap  Technical design  [Needs you 2|Blocked 3|Building 5|All]        ⌕  ● Changed 5  Add   ⤢  ✕
☐ Item                              Status        S D T   Blocked by   Ticket   │ Details (320px)
☐     ├ ● Score at submission       ○ Specified   ✓ ✓ –                         │ Path to Ready …
☐     ├ ● Append-only attempt log   ! Blocked     ✓ – –                Working  │ Blocked · since 2:03 PM …
```
- The output has two views, **Roadmap** and **Technical design** (an amber "!" after it when steps need a
  technical design and none exists), as underlined tabs in the output's one bar; the conversation is the **Engineering
  chat**. `/p/<id>/plan` (and the old `/roadmap`) open it. In chat view the header's chip says `Roadmap · 2 to mark Ready`
  (neutral), or `Roadmap · 1 blocked ●` (amber, first) while Build has stopped on any step (`outputChips.planChip`).
- **The bar (G7: no filter row):** the views inline when the output is ≥ 900px wide (Linear's view tabs), else one
  `View: Needs you ▾` select (the "View:" prefix and the word "Changed" drop under 680px); ⌕ opens a search field (also
  /); **Changed n**; Add. With steps checked the bar is "n selected · **Mark Ready (k eligible)** · Clear" instead.
- **Details** of a selected item open in a 320px panel beside the table inside the output (Claude's side panel) when the
  output is ≥ 900px wide, below the table otherwise — only while an item is selected. Selecting an item shows the
  Roadmap view; a document chip shows Technical design; both open the output (`revealOutput`). "Ask in the
  Engineering chat" prefills the message box and brings the conversation back from full view.
- **Views** from fixed server rules (`Roadmap.readiness`): **Needs you** · **Blocked** · **Building** · **All**
  (finished subtrees fold as "n done"). Search is a case-insensitive substring of titles. **Changed n** filters to
  items changed since you last looked; the table's foot then offers Mark all seen.
- **Rows** are 32px (Claude's list row; the sidebar's). **Columns:** Status (glyph + word; parents a bar and done/total) ·
  Gates **S D T** (✓ passed, ✗ missing in amber, – not needed; the missing pieces in the tooltip) · Blocked by (the first
  unfinished dependency +n, a `row` link; ⚠ amber when Ready but waiting) · Ticket (its phase; opens it in Build).
  Hierarchy is indentation with CSS-border connectors. Below 680px of table width Blocked by drops, below 520px Ticket.
- **Blocked steps** (Build stopped and waits for the owner: the item's `blocked` marker, docs/ORCHESTRATOR.md §2.2a;
  `planBlocked.ts`): the status cell shows an amber **! Blocked** in place of the status word (colour = state; amber =
  waits for you), its tooltip the reason, what clears it and the step's status. The Blocked view includes them.
- Unseen = a cyan `--info` dot before the title. A checkbox per step (X); Mark Ready on several lists every refusal in
  the server's own words.
- **Details:** breadcrumb, title, ⋯ (Edit, Add child, Move, Mark Ready without approval…, Delete); a status control
  offering only owner-settable statuses; **Path to Ready** (one line per gate, each failing line with its fix) and
  **Mark Ready** (the page's strong action; secondary while steps are checked, since the bar's is then); Depends on
  (editable) and Blocks; History folded, Undo only where the server accepts it.
- **Blocked** (first section of a blocked step's details, its heading amber): "since <time>", the reason as a sentence,
  the CTO's text, then links — the ticket (opens it in Build), the CTO's message in the room (`openMessage`), the
  document section a spec issue is about — and the resolution. With a question linked to the block, **Answer in the
  Inbox** opens the Inbox on that question's stage and expands its answer (answering any linked question resolves the
  block). Without one (a cancelled ticket) the four options are radios here, each with its effect: Clarify needs the
  clarification, Relax the acceptance criteria (prefilled with the current ones, one per line, editable), then
  **Resolve** (secondary; `POST /roadmap/items/:id/resolve-block`). A blocked Ready step has no "Back to …" button: it
  goes back only through its resolution. (The Inbox's own Clarify/Relax answer form is the `ui-int` branch's; once it is
  merged this section can answer inline with it.)
- **Keys:** ↑↓ ← → Home End, Enter details, X check, R Mark Ready, N add, ⌥↑↓ reorder, / search, Esc — listed with the
  gates and marks under **How to read this** at the table's foot (no legend line always on).
- **Sidebar status:** the item count, "n to mark Ready", "n blocked", Ready, building, done (`stageStatus.planLine`).

### Build: Tickets · Agents · CTO (`components/Build.tsx`, `components/build/*`, `styles/build.css`)
The header: `Build › <open ticket>`, the view tabs **Tickets · Agents · CTO** (plain amber counts: Build's "n to you",
open CTO questions), "● n agents working", "`main` is n commits ahead · Copy pull command" (only while merged work is
not in the owner's checkout), the **Work mode** switch, ⋯ Build settings. Agents and CTO use a `SplitView`.
- **Tickets** (default): the list on the left, 320px (`--panel-w`; Claude's panel, GitHub's tree), its filter in a 45px
  bar, grouped by fixed rules in `buildModel.ts` — **Tickets that need you**, **Running**, **Queued**, **Done** (13px labels on 32px
  rows, with counts). A row: state mark, title, the one word that waits on you, then one line of facts (the active agent,
  output n/3, running time, time since the last event — amber after 10 minutes, `STALE_AFTER_MS`), cut with an ellipsis.
  The "Tickets that need you" group is the list's one ticket count (G15: no separate needs row). With no ticket open
  the detail shows **Waiting for you · n** — the Inbox's Build items (`<InboxList stage="build" />`), which count Inbox
  items, not tickets, so the two numbers have different names; ✕ in a ticket's header or Esc returns to it. Filter by title
  substring; J / K next / previous ticket.
- **One ticket** (modelled on a pull request): Linear's header — the title (20/28, `--text-object`), status,
  **Run this ticket** (once it has an output: the product from this ticket's change, `ticket:<id>`, so you can try it
  before approving the merge; while it runs it shows the run's state and opens the Run panel), `2 / 7 ↑ ↓` (its place in
  the list's order, the same as J / K), ⋯ (Open in Plan, Resume, Revert merge… on a merged
  ticket), ✕ — then the meta line (attempt/output, roadmap item, spec and design links, branch, merged by). While
  anything waits, the **decision bar** (Conductor's status bar, `.tv-decide`) sits above the tabs: one 44px line per
  thing — `● Ready to merge · attempt · commit · size · n reasons ▸ · Send back · Approve and merge` (the reasons
  unfold under the line; **Send back** opens the note it needs, with "Send back to the worker"; the green **Approve and
  merge** asks to confirm), `● The CTO asks … · Answer…`, `● Input needed … · Transcript · Reply…`, `● Escalated to you
  … · n attempts ▸ · Resume ticket`, `● Failed … · Transcript · Dismiss` (the Inbox's verbs). Details stay folded; the
  bar never takes more than half the ticket. Tabs (GitHub's PR tabs: 40px, 14px, the current one underlined, counts as
  grey pills; they scroll sideways inside their bar when narrow): **Summary** · **Changes n** (the current output's
  files) · **Reviews n** (one row per required reviewer, "not run" included, named by label: "ChatGPT reviewer",
  "Designer", "Security") · **Agents n** · **Log**. A ticket waiting for a merge decision opens on Changes. A merge card
  elsewhere offers **Reject** and the green **Approve merge**.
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

### URLs
A room's URL is its current chapter's (`/p/<id>/g/<room>/d/<chapter>`); `/p/<id>/define`, `/design`, `/plan[?stage=…]`,
`/inbox`, `/library`, `/build/<view>` (`/build/tickets/t/<ticket>`, `/build/agents/a/<agent>`, `/build/cto`); `/usage`,
`/settings/<tab>`. Old `/roadmap`, `/work` and Build tab URLs redirect (`/build/overview` and `/build/merges` →
Tickets, `/build/team` → Agents).

## Copy
Every word follows `docs/COPY.md` (voice, sentence case, fixed verbs, counts as badges, the glossary and banned words).
