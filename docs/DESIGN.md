# Assembly Line design system

**Direction (owner, 2026-10-31): a calm professional tool** — Slack and Linear rather than a terminal costume. Usability
comes first; style serves reading and steering long conversations. Inter for the interface and chat, JetBrains Mono for
code, IBM Plex Serif for documents; framed panes on a desk; colour from real editor schemes. Components are our own small
set on design tokens in plain CSS, with no UI library. The earlier terminal direction (2026-10-30) and why it was
replaced are in `docs/DESIGN-TERMINAL.md`; some of its grammar remains where it carries information (status glyphs,
tree connectors, the braille spinner).

## Brief
- **Subject:** a workspace where one founder runs product and architecture discussions with GPT and Claude, and turns them into specifications and approved decisions.
- **Audience:** one expert user, many hours a week, on a 13–15" MacBook. Follows macOS light/dark.
- **Primary job:** read and steer long technical conversations, and keep the resulting document and decisions trustworthy.

## Stylesheets
`palettes.css` (generated colour) → `tokens.css` (derived tints, type, space, shape, motion, layout) → `base.css` (reset,
type, Markdown, spinner) → `web/src/ui/ui.css` (component set) → `app.css` (screens) → `shell.css` (page header,
workspace, sidebar navigation, Inbox, Library, palette) → one file per stage body (`<stage>.css`). Components use tokens only; a
one-off value needs a comment saying why.

## Tokens

### Colour: three schemes × light/dark, semantic roles only
Tokyo Night (default), Kanagawa and Catppuccin, each with its official dark and light variant, chosen under ⋯ → Appearance.
`web/tools/palettes.mjs` maps each variant's official hex values to these roles and verifies AA:

| Token | Use |
|---|---|
| `--desk` | behind the panes (the gaps between frames) |
| `--canvas` | pane background |
| `--surface`, `--surface-hover` | code blocks, title bars, wells; hover |
| `--line`, `--line-strong`, `--frame` | rules inside panes; control borders; pane, dialog and menu frames |
| `--ink`, `--ink-2`, `--ink-3` | primary, secondary and tertiary text (all ≥ 4.5:1, each step ≥ 1.25× the next in contrast) |
| `--accent`, `--accent-ink`, `--accent-2` | focus, primary action (reverse video), links, prompt, work in progress; text on accent; secondary accents |
| `--info` | unseen or changed since you looked (see Colour roles) |
| `--approved`, `--draft`, `--danger` | done or approved; needs you; failed or destructive |
| `--sel-bg`, `--sel-ink` | the selected row, tab or segment (the scheme's visual-selection colour) |
| `--syn-*` | code highlighting (keyword, string, number, function, type, comment, attr) |
| `--avatar-1…6`, `--avatar-N-name`, `--avatar-ink` | participant colours (blue, teal, violet, yellow, green, orange), their AA text variant, initials |
| `--series-1…4` | usage chart: Claude, ChatGPT, OpenRouter, fake |

Tints (`--accent-tint`, `--approved-tint`, `--draft-tint`, `--info-tint`, `--danger-tint`, `--scrim`) are mixed from these in
`tokens.css`, so every scheme gets them without new hues. Participant colours appear only on avatars and names.

#### Colour roles (hierarchy review, 2026-10-31)
Each hue means one thing, so a glance can find what matters:

| Hue | Means | Examples |
|---|---|---|
| amber `--draft` | **needs you**: something waits for the owner | merge to approve, escalation, a question to answer, a flagged review, a failed gate, an unapproved draft, a limit warning, a message waiting for you to Send |
| cyan `--info` | **unseen or changed** since you looked or since approval | roadmap "changes" link and dot, the side pane's Roadmap tab dot, "spec changed" / "design changed" in the sidebar stages, `~` changed blocks in a diff, a participant's per-discussion settings |
| blue `--accent` | links, focus, the primary action; work in progress | building / in review, a discussion wrapping up, typed commands |
| green `--approved` | done, approved, merged | |
| red `--danger` | failed, refused, destructive | |

The one exception is `<mark>` (search hits), which keeps the amber tint by convention. Tab counts follow the same rule:
a tab shows a count only when the items wait for the owner (Merges to approve, CTO questions, Review); an unseen change
is a cyan dot, never a count. `test/stages.test.ts` pins the sidebar stage tones.

#### Dimming: three ink levels, one rule
- `--ink`: what you read — titles, names, message and document text.
- `--ink-2`: what explains it — hints, labels, captions, notes.
- `--ink-3`: machine facts that support but never lead — commit hashes, diff stats, times, attempt/output counters,
  glyph rails. Use `MetaLine tone="meta"` for such a run; a commit hash is always `CommitHash` (7 characters, the full
  hash in the tooltip, click to copy).

The light variants step the three levels apart by at least 1.25× contrast (light ladder in DESIGN-TERMINAL.md §3), so
the dimming reads in light mode as well as in dark.

### Type: a sans for reading, mono for code, a serif for documents
- **Inter** (variable; 400, 500 for buttons, 600 for emphasis and titles): interface and chat (the default; Settings →
  Appearance can choose a monospaced font instead).
- **JetBrains Mono** (400, 400 italic, 700): code, ids and anything that must line up in columns, whatever interface font
  is chosen (`--font-mono` is fixed). Tree connectors (`├─ │ └─`) use it so they stay aligned.
- **IBM Plex Serif** (400, 400 italic, 600): document body and headings only. Headings carry no `#` marks.
- Bundled locally (`@fontsource*`, OFL), no network fetch; the CSP is unchanged.

| Role | Size / line height | Weight |
|---|---|---|
| Micro (counts, avatar initials) | 11 / 16 | 400 |
| Small (metadata, hints, tabs) | 12 / 18 | 400 |
| UI (controls, lists, titles) | 13 / 20 | 400; 500 buttons; 600 emphasis and titles |
| Chat body and chat headings (Prose) | 14 / 22, max 76ch | 400; headings 600, no `##` |
| Document body (serif) | 16 / 26, max 68ch | 400 |
| Document H1 / H2 / H3 (serif) | 22/30, 18/26, 16/26 | 600 |
| Code / code small | 13 / 20, 12 / 18 | 400 |

Sentence case everywhere: no all-caps labels, no tracked-out eyebrows.

### Space, shape, depth
- **Spacing:** see Spacing (spec) below. Horizontal in `ch`; vertical from the `--s-N` / `--py-N` tokens. Rows are 26px (controls), 20px (UI text), 22px (chat) in Comfortable; one 20px row in Grid.
- **Corners:** 10px for pane frames and dialogs, 6px for controls, menus, code and cells, 8px for message rows.
- **Depth:** frames separate panes, dialogs and menus; solid hairlines (`--line`) divide rows and sections. The one
  shadow is the message action toolbar, which floats over the text.
- **Buttons:** secondary buttons are bordered on `--surface` (no `[ brackets ]`); primary is filled with `--accent`.
- **Panes** carry no frame labels; the pane holding keyboard focus (⌥⌘1/2/3) gets the accent frame.
- **Motion:** state changes only (≤120ms) and the braille spinner; `prefers-reduced-motion` freezes the spinner.
- **Density (Settings → Appearance):** Comfortable is the default. **Compact** snaps everything to the character grid like a real terminal UI:
  every row and line height is one row (`--lh-ui`, 20px), vertical spacing is 0 or whole rows, horizontal spacing whole
  `ch`, square corners. Compact and Comfortable loosen it. All sizes come from tokens (`tokens.css`): row heights
  `--row-xs … --row-xl`, small spacings `--py-N` (vertical) / `--px-N` (horizontal) / `--gx-N` (a gap's column part),
  `--sx-N` (the column part of `gap: var(--s-N)`). Each token keeps its pre-Grid value under Comfortable and snaps under
  `:root[data-density="grid"]`, so components follow without per-component rules. Text keeps its sizes (small text stays
  small, so nothing wraps more); documents keep their serif measure. Measured on the dev seed at 1440×900: the same six
  messages take 1,274px in Grid vs 1,591px in Comfortable (−20%); the org chart 680px vs 714px; the stage list 160px vs 222px.

### Spacing (spec, 2026-10-31)
One scale, from tokens only (`tokens.css`); `test/spacing.test.ts` rejects raw pixel margins, paddings and gaps.

| What | Value | Token |
|---|---|---|
| Horizontal anything | whole `ch` (½ch only inside a control) | `--px-N`, `--gx-N`, `1ch`… |
| A pane's inner edge (header, content, composer, frame label) | 2ch (1ch below 900px) | `--pane-gutter` |
| Between panes | 1ch (Grid) / 6px | `--gap-pane` |
| Above the panes (frame labels) | 12px (10px narrow) | `--frame-top` |
| Rows in a list or tree | 0 — rows are one row high | `--row*` |
| Small gaps (a control and its hint, a toggle and its panel) | half a row | `--s-1` … `--s-3` |
| Between sections of a view or pane | one row | `--s-4` |
| Between blocks of prose (Prose) | one row | `--s-prose` |
| Before a footer / at the end of a scroll area | two rows | `--s-8` |
| Control padding | `--py-N` / `--px-N` | — |

Allowed raw pixels: border compensation inside `calc()` (`calc(2ch - 1px)`, so a 1px rule keeps the text on the grid)
and the token definitions themselves. Prose and serif documents keep their own `em` rhythm.

### Alignment rules (checked by `.tmp/ux-measure.ts`)
1. **One left edge per pane:** the frame label, the first header control, the first content block and the composer's
   To: line start at the pane's inner edge (border + `--pane-gutter`), ±1px.
2. **Header controls are one row high**, and every control in a header row has the same height.
3. **Headers fit:** nothing in a header leaves it, and nothing hides behind horizontal scrolling (tabs included); a
   title keeps at least 16ch.
4. **Highlights line up:** every row highlight in a sidebar list ends on the same column; only the deepest selected row
   is highlighted (see Sidebar).
5. **Tooltips** sit below their control, aligned to its start edge when it is in the left half of the viewport and to
   its end edge in the right half (`tipPlacement`), and never leave the viewport.
6. **Team chart geometry**, for 1, 2 and many (overflowing) columns, Active and All, scroll start and end: the CTO's
   centre and stem are on the midpoint of the first and last column heads (≤1px, in content coordinates); the bus spans
   first → last head centre (none for one column); every head and filled cell has its connector at its centre; boxes
   are centred in their cells; no lane is clipped (scrollHeight = clientHeight); when the chart fits, the head midpoint
   is the card's centre (≤1px); the overflow hints count exactly the hidden columns.
7. **Shared geometry uses registered lengths or px/rem**, never `ch` across elements of different font sizes
   (`@property --box-w/--cell-w/--label-w/--pane-gutter/--reading-measure`).

Checked at 1280×800, 1340×860, 1440×900 and 1600×900 (charts at 1340×860 and 1440×900), with the pane closed, open as a
drawer and pinned: `AL_PORT=4381 AL_DEV_SEED_CHARTS=1 AL_DEV_SEED_THREAD=1 node web/dev-server.ts` then
`node .tmp/ux-measure.ts http://127.0.0.1:4381 <prefix> --strict`.

## Layout
```
 [1] workspace ─────╮ [2] discussion ──────────────────────────────╮ [3] pane ─────────────────╮
│ ◆ Learning Platform ▾   │ Product › Chapter 4  PM TL ▾ [Close chapter] [Wrap up] ▣ ⋯ │ Review(9) [Documents] … │
│ / Search…               ├──────────────────────────────────────────────────────┤──────────────────────────│
│ 1 Define  spec approved │ ── ⌄ Scope of the first release · 25 Oct · 2 decisions ──│ Assessment engine spec   │
│   ⌄ 3 past chapters     │ ─────────────── Chapter 4 · now ─────────────────────│ ● Draft  Edit [Approve]  │
│   ├─ Scoring and parti… │ GP PM  Product Manager  10:41 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄  │ # Serif title            │
│ 2 Design …              │ ┄ ⠙ PM is replying │ Tech Lead next ┄┄┄┄┄┄┄ [ Stop ]  │ + @@ added @@            │
│ ─ Usage                 │ To: PM ▾ · Reply only when asked ▾    [ + New topic ]│                          │
╰─────────────────────────╯──────────────────────────────────────────────────────╯──────────────────────────╯
```
- Panes are frames with numbered titles; the pane holding focus gets the accent frame. ⌥⌘1/2/3 focus a pane.
- The discussion header adapts to the pane's own width (container queries); see Message anatomy and Responsive layout below.

### Grid for structure, rhythm for reading (UX overhaul, 2026-10-31)
Chrome (rows, lists, headers, tables, the composer) stays on the one-row grid. Reading regions — replies, knowledge
bodies, wrap-up summaries, the CTO chat — are wrapped in the shared `Prose` component (`web/src/ui/Display.tsx`), which
sets its own rhythm on top of the grid, still in monospace:
- line height one row (`--lh-prose`: 20px ≈ 1.43× the 14px text; Comfortable keeps `--lh-chat`), exactly one blank row
  between blocks (paragraphs, headings, code blocks, blocks inside a list item: `--s-prose`), and no gap between the
  items of one list, so wrapped lines read as one block and blocks stay distinct; the measure is `--reading-measure` (76ch);
- inline code (L1) is marked only by a 1px underline in a tint (`--code-inline-rule`): no fill, no padding box; code
  blocks and documents keep their own treatment;
- headings drop the literal `##` (weight carries the level); inline code is underlined in the string colour instead of a
  filled chip, so it doesn't break the line rhythm;
- an optional participant-coloured left rule (`rule`) replaces the old message box.

### Page header (`ui/PageHeader.tsx`) and room controls
```
1 Define › Chapter 4   [Spec|Chat]                 ● 2 replies   ▣  (PM TL ▾)  [Close chapter… ▾]  ⋯
```
- One header on every page, one row: `n Stage › object`, the view switch, then (right) the stage's activity, its controls,
  its one primary action and ⋯. Pages are siblings: no back arrows (Usage, Settings, Inbox and Library use the same
  header). Narrow windows (< 900px) show a sidebar button first.
- **Names:** the stage's name as the sidebar says it (Define, Design, Plan, Build), never the room's ("Product" is the
  title's tooltip). The object is what the page shows inside the stage: a chapter, a document, a ticket.
- **View switch** (`Segmented`) sits right after the title on every stage, e.g. Define **Spec · Chat**, Plan **Roadmap ·
  Chat**, the Inbox's stage filter, the Library's sections.
- **⋯ holds only this page's actions and settings.** A room's ⋯: Briefing, Repository ▸ (read-only, with its commit), Chat
  settings. Build's ⋯: Build settings. App things (Appearance, Accounts, Usage) live in Settings and the palette only; the
  project menu holds projects, New project, Project settings and Archived projects.
- **One chapter control:** "Close chapter… ▾" opens Wrap up (summarise and review; the chapter stays open) and Close
  chapter (files it and starts the next; ⌥N). The composer has no "+ New topic".
- **Activity:** `HeaderActivity` shows "● n replies" (rooms) or "● n agents working" (Build). In a room the activity line
  above the composer ("PM is replying · Stop") is the one global Stop; the header adds Stop only when the conversation is
  not on screen (Define's Spec view).
- Every header control is the small row height (`--row-xs`). Container queries on the page: < 640px the object and meta
  hide; < 520px the activity keeps only its dot.
- **Routing lives in the composer:** the To: line holds the recipients and the discussion mode — "Reply only when asked",
  "Automatic, up to N turns", "Until they settle" (`MODE_LABEL` / `modeLabel` in `lib.ts`). While anything runs, one
  status line above the composer says who is replying, waiting or next, with Stop.

### Message anatomy
```
[PM]  PM  Product Manager  10:41        (hover: model · effort · #12 · provenance)      ┌ ↩ ⧉ ┐ ← floating toolbar
      Treat every attempt as an **append-only event**…                                  ← body (Prose)
      …                                                                                 ← cut after 24 lines
      [✎ Attempt log spec v1 → v2]  [◐ Roadmap 2]  Activity (7)  ? asked Claude [Send]  Settled
      ✗ Tech Lead · failed (timed out) retried as #4                                    ← a superseded failure
```
- **Row (Slack-style):** the avatar (32px, `--msg-av`) in its own column; the header, body and footer share the text column
  beside it. The whole row highlights on hover or keyboard focus (`--msg-hover`), so where a message starts and ends is
  always visible. The owner's own messages carry a soft accent tint (`--msg-owner`); never right-aligned, never a bubble
  (replies are long, multi-party and full of code and lists, which bubbles would squeeze).
- **Header:** name (bold, in the participant's colour; "You" for the owner), role, `→ to` when addressed, time. Technical
  details appear on hover.
- **Actions:** Reply, Copy, Edit and resend, Retry float in a small raised toolbar over the row's top right edge, on hover
  or focus.
- **Collapse:** agent replies longer than 24 lines (`REPLY_ROWS`) are cut at the bottom of the last whole line inside the
  limit and get "Show N more lines"; a cut never hides just one line. Expanded replies are remembered (pref
  `expandedReplies`, the 500 most recent; `setExpandedIn` in `web/src/messageFooter.ts`).
- **Footer:** one wrapping row. Changes are chips: versions of one document merge by `artifactId` into a range
  ("v10 → v11", the diff runs from before the first to the last); mockup screens merge by document + screen; then the
  roadmap change count, Activity (opens the stored activity below), pending hand-offs and the message's states.
- **Retries:** a failure that was retried shows as one muted line, on the text column, linking to its retry through the
  explicit `meta.retriedAs` the engine writes; nothing is matched by time or text.

### Sidebar (navigation only)
```
◆ Learning Platform ▾
⌕ Search…            ⌘K      ← opens the command palette
▣ Inbox               8      ← amber badge: everything waiting for you (⌥0)
1 Define        2 to you     ← amber badge opens the Inbox filtered to the stage
2 Design        design draft
3 Plan          4 building
4 Build         4 to you
──────────────
⌄ 3 past chapters            ← the current stage's chapters only
Library
Usage        Claude 5 h 41%  ← the live plan limit
Settings
```
- **One status per stage, one rule** (`stageStatus.ts`): if anything in the stage waits for the owner, the status is the
  amber "n to you" — the Inbox's explicit count for that stage — and it opens the Inbox filtered to the stage; otherwise a
  neutral fact in `--ink-3` ("spec approved", "4 building"), at most 20 characters (`STATUS_MAX`), the full counts in the
  tooltip. An unapproved draft never reads "approved": any spec draft wins.
- **Chapters:** only the current stage's past chapters (newest first, 8 before "Show all n"), behind a fold row that is
  open by default; the owner's toggle is remembered per project and stage. A chapter waiting for its title says "to
  confirm".
- Not here: the roadmap outline (Plan is the outline), other stages' chapter trees, search results (the palette).
- **Rail** (900–1179px): stage numbers keep their "to you" counts; the Inbox keeps its badge.

### Plan (`components/Plan.tsx`, `styles/plan.css`)
```
3 Plan › Chapter 3  6/15 done  [Roadmap|Chat]                        ▣  (TL PM ▾)  [Close chapter… ▾]  ⋯
[Needs you 2|Blocked 3|Building 5|All]  ⌕ Search steps…  /       ● Changed (5)  Add │ Details · Engineering chat · Technical design
☐ ITEM                              STATUS        S D T   BLOCKED BY          TICKET │ Assessment engine › Attempts › Scoring
▾ Assessment engine  2 done         ▬▬▭▭▭ 2/8                                         │ Partial credit for multi-select    ⋯ ✕
  └ ▾ Scoring                       0/3                                               │ ○ Specified ▾  Ready is set with Mark Ready
☐     ├ ● Score at submission       ○ Specified   ✓ ✓ –                               │ Path to Ready                     4 to go
☐     └ ● Partial credit…           ○ Specified   ✓ ✗ ✗   Score at submission         │ ✓ 1 acceptance criterion
☐ Pin rubric version on each score  ○ Ready       ✓ – –   ⚠ Append-only attempt log   │ ✗ Design linked        [Link design…]
                                                                                     │ [Mark Ready]   Depends on · Blocks · History
```
- **One page, two views** (Define's pattern): **Roadmap** — the roadmap as a tree-table on the left, a StageWorkspace column
  (id `plan`) on the right with **Details** (only while an item is selected), **Engineering chat** (RoomConversation) and
  **Technical design** (the project's `tech` document; empty state: ask in the chat); **Chat** — the Engineering room full
  width. `/p/<id>/plan` (and the old `/roadmap`) open the Engineering room's page on Roadmap; the URL is the room's chapter.
- **Views** come from fixed server rules (`Roadmap.readiness`): **Needs you** (Planned/Specified/Designed and only owner
  approvals missing, nothing missing = ready to mark) · **Blocked** (an unfinished dependency, or Specified/Designed with a
  link or acceptance criteria missing) · **Building** (Ready, In progress, In review) · **All** (finished subtrees fold into
  their parent row as "n done"; "Show them" in the footer). Search is a case-insensitive substring of titles (a parent's
  match keeps its children). "Changed (n)" filters to items changed since the owner last looked, with Mark all seen.
- **Columns:** Status (glyph + word; parents a bar and done/total) · Gates **Spec · Design · Tech** as ✓ passed, ✗ missing
  (amber), – not needed, the missing pieces in the tooltip · Blocked by (first unfinished dependency +n; ⚠ amber when the
  step is Ready but waits) · Ticket (phase, opens it in Build). Below 680px of table width Blocked by drops (the ⚠ moves
  into Status), below 520px Ticket. Hierarchy is indentation with CSS-border connectors.
- **Unseen = cyan `--info` dot** before the title (never the accent; selection uses `--sel-bg`).
- **Several at once:** a checkbox per step (X toggles); the bar "n selected · Mark Ready (k eligible) · Clear" marks each
  through the gates and lists every refusal in the server's own words.
- **Details:** breadcrumb, title, ⋯ (Edit, Add child, Move up/down, Mark Ready without approval…, Delete); the status
  control offers only what the owner sets here (Planned, Specified, Designed with a UI, Dropped; Ready → "Back to …" while
  no ticket is open; In progress/In review/Done are Build's and only shown). **Path to Ready**: one line per gate step,
  each failing line with its fix (Add criteria, Link spec… / Link design… / Link technical design… — a picker over the
  documents' own section headings — or Review… for an approval), the Has a UI / Needs a technical design switches, and
  **Mark Ready** (a UI step not yet Designed records Designed, then Ready). Depends on (Add…, ✕ to remove) and Blocks.
  History is folded; **Undo shows only where the server would accept it** (`undoable`), never on Build's moves, which name
  their ticket instead of an id.
- **Keys** (the table): ↑↓ ← → Home End, Enter details, X check, R Mark Ready, N add next to the row (inline row: Enter
  adds and stays open for the next, Esc closes), ⌥↑↓ reorder, / search, Esc clears the checks, then closes details.
- **Sidebar status:** "n to mark Ready" (amber) first, then "n blocked", then building (`stageStatus.planLine`); anything
  in the Inbox for Plan still shows "n to you".
- **A discussion's Roadmap tab** (LEGACY side pane, Design room) lists only this discussion's changes and items, each
  opening Plan.

### Chart overflow
When the Team chart is wider than its card, `[ n more columns → ]` and `[ ← n ]` sit above it at its two edges. n counts
the column heads cut at the right or left edge (measured from the heads'
boxes on scroll and resize — a count, not an estimate). Each is a keyboard-reachable button that scrolls the next
hidden column fully into view (instantly under reduced motion). Neither shows when the chart fits. The measurement
script checks both counts at scroll start and end, at 1340×860 and 1440×900.

### Help, on demand
Views explain their glyphs and groupings behind one shared control: `HelpToggle` ("How to read this", in the toolbar
or card actions) and `HelpPanel` where the view puts it (`HelpDisclosure` keeps both together). No legend is always on;
`test/ui-consistency.test.ts` checks it. Team (Build) and Plan use it.

### Starters
An empty discussion's welcome card (Define and Design) and the empty CTO chat (Build) offer three fixed starter prompts
per stage (`web/src/starters.ts`), as chips under "Try:". Picking one only fills the message box (`prefillComposer`)
with the caret at the end; the owner edits and sends it. Starters never address anyone — the To: line decides.

### Define: the Spec view (`components/Spec.tsx`, `styles/define.css`)
```
› Needs you  Do learners see … · Is partial credit …                (Define's Inbox items not shown elsewhere here)
Assessment engine spec ▾  ● Draft v4                              [ Edit ]  ⋯
› 3 sections changed since v1 ▾                  [ Review changes ]  Approve v4     (sticky; only while unapproved)
Outline                 Assessment engine — specification
  Goals                 Goals …
  Data model        ●  ┃ Data model                                   Changed in v4
  Scoring           ●  ┃ Scoring                                      Changed in v2
```
- The document is the room's document (`groups.document_id`), first in the switcher ("This chat's document", then
  "Other documents"); ⋯ has "Use as this chat's document" for another one.
- Changed sections come only from the server's per-version records (`detail.changes`), matched to headings by exact
  path; `specSections.ts` cuts the text at its headings exactly as the server's `parseSections`, so the outline, the
  marks and the scroll targets are the same paths. The outline shows when the main surface is ≥ 720px wide; the count
  menu lists the same sections at any width. Review changes is the exact block diff (`docDiff.ts`) with Undo per change.
- A message's document chip ("Assessment engine spec › Scoring v2", "› 2 sections") scrolls the spec to those sections
  and marks them briefly; it never swaps the main surface for a diff.
- "Needs you" is `InboxList stage="define"` minus what the page shows in its own place (the shown document's
  version → the approval bar; the chapter title → the conversation's confirm bar while the column is open); folded by
  default to one line, no count (the sidebar has it).
- The welcome card of an empty chapter: purpose, the spec's state, starters, one line of agents and reply mode.

### Documents in the side pane (LEGACY: Design and Plan rooms)
```
Attempt log spec ▾   ● Draft v12                     [ Edit ]  Approve  ⋯
[ Changes since v11 | Full ]                           (only when the draft is newer than an approval)
```
- One line: the title is the document picker; the status is one fact from `docStatus` (`✓ Approved v11` / `Draft v12`),
  with the detail in its tooltip; Edit; Approve (the latest version); ⋯ holds Rename (in place: Enter saves, Esc
  cancels), New document, Version history, the approved version, export and restore. It wraps to a second row only when
  the pane is too narrow (the 360px pinned pane).
- The document body is serif at 15/24 in the pane (`--text-doc-pane`), 16/26 elsewhere.
- Pane tabs: Review (count) · Documents · Roadmap (dot for unseen changes) · Library
  (Knowledge | Sources). In the pinned pane "Documents" shows as "Docs" (the long label stays the accessible name) and
  the widen control is hidden, so no tab hides behind scrolling.

### Responsive layout (`web/src/layout.ts`, `ui/StageWorkspace.tsx`)
Explicit window-width breakpoints; nothing is measured.

| Window | Sidebar | A stage's right column (StageWorkspace) | LEGACY side pane (no room uses it) |
|---|---|---|---|
| ≥ 1500px | 232px column | docked, 360–720px, remembered | docked 440px |
| 1180–1499px | 232px column | docked, never a dimming drawer | drawer 480px, pinnable |
| 900–1179px | 44px rail with counts | overlay from the right, closed by default | overlay drawer |
| < 900px | overlay | overlay | overlay drawer; the gutter drops to 1ch |

Esc closes an overlay. Every pane shares one horizontal gutter, `--pane-gutter` (2ch).

### Stages (the assembly line)
The sidebar lists a project's stages in order, each with a one-line status (fixed formats in `web/src/stageStatus.ts`
over the counts from `GET /projects/:id/stages`): **1 Define** (the Product room), **2 Design** (the Design room),
**3 Plan** (the Engineering room, and the roadmap), **4 Build** (the CTO and its team). Clicking a stage opens its room at
the current chapter (`routes.ts stageTarget`). ⌥1–⌥4 (Alt+Shift+1–4 elsewhere) switch stages.

### Rooms and chapters (2026-10-31; docs/ARCHITECTURE.md §6.7)
- **One continuous scroll per room.** Past chapters come first as folded dividers in the day-divider's shape:
  `── ⌄ <title> · <date> · <n> decisions · <Document> v<n> · <n> roadmap changes ──` (`chapters.ts dividerParts`; each
  part only when the records have it). The twisty unfolds one: its confirmed summary, then its messages, read-only. A
  "Chapter n · now" divider marks where the current chapter starts.
- **Header:** `<Room> › Chapter n`, then the stage's view switch (Define Spec | Chat, Plan Roadmap | Chat), participants, **Close chapter** (disabled
  while the chapter is empty), **Wrap up** (the old Finish; ends nothing), the pane toggle and ⋯ (New topic, Briefing,
  Repository, Room settings, …). Below 520px Close chapter and Wrap up become icons.
- **Composer:** `[ + New topic ]` (⌥N, registry id `room.newTopic`) at the right of the To: line.
- **Confirm bar:** while a closed chapter waits for the owner, a bar above the message box (amber rule: it needs you) says
  "Chapter n closed. <Lead> proposes “title”." with **Confirm** (primary, one click), **Edit…** (a sheet with the title and
  summary) and **Skip** (titles it "Chapter n · <date>"). While the lead writes, it says so; if no title came, it gives the
  reason and offers Name it… / Skip.
- **Guests:** the @suggestions list the other rooms' participants as "guest from <Room>"; the empty chapter's card names
  them. Members (and @all) come first.
- **Plan has one stage and two views**: Roadmap (the tree-table with the Engineering chat in its column) and Chat (see Plan above).

**Each room's conversation is the same** (chat, composer, Close chapter / Wrap up); each stage gives it its own body
(Define: Spec · Chat; Design: Screens · Document · Chat, below). A reply's mockup versions show as chips that open that
screen and version in Design's Screens view.

### Design (`components/design/*`, `styles/design.css`)
```
2 Design › Practice session design  v2 approved · 3 screens to approve  [Screens|Document|Chat]   ▣ (DE PM) [Close chapter…] [Approve design…] ⋯
┌ screens column ───┬ ▣ All screens 5            [Mobile|Tablet|Desktop] [50% ▾] ┬ [Chat · Chapter 4 | Notes · 2] ┐
│ SCREENS 5         │ ● Question list v1 Approved   ◐ Question v1 → v2 Changed   │ messages …                     │
│ ● Question list v1│ ┌─────────┐                    ┌─────────┐                  │                                │
│ ◐ Question v1 → v2│ │ (frame) │                    │ (frame) │                  │                                │
│ ○ Review answers  │ └─────────┘                    └─────────┘                  │                                │
│ NEEDS DESIGN 1    │ → Question                      → Question list, Results    │ To: Designer · Reply only when… │
│ DESIGNED 0        │                                                              │ [Message Designer…]            │
```
- **Screens** (default): the screens column (each screen's approval state from the latest approval set: ● approved, ◐
  changed since approval, ○ never approved, in the status colours; an accent dot = a version newer than the one you last
  opened; draft-note counts), then the roadmap steps that **Need design** (UI, Specified) and are **Designed**. The main
  surface is the **board** (every screen as a live frame at one shared scale per device: 25–75%, remembered; frames load
  only while on screen), a **screen** (Fit or 100%, versions ‹ v2 ›, click-through between screens, its summary and
  links), or **Compare** (two versions side by side; default the approved one and the current one). The device switch is
  remembered; ▣ hides the screens list for a wider frame.
- **Document**: the screens of this design (each opens in Screens), then the design document (Edit, history, ⋯ as in the
  side pane; no Approve on the document line — the page has one).
- **Chat**: the conversation full width.
- The column has two tabs: **Chat** and **Notes**. A note is written on the screen open in Screens (its version and device
  width are recorded with it) and stays a draft until **Send to Designer**: one owner message to the Designer whose text
  the app writes from the notes' fields (screen, slug, version, width) and whose chips open those screens.
- **Approve design…** (the page's primary action, the Inbox's Review…, the palette) opens one sheet: the document version,
  every screen with its version change (Compare), notes not sent yet, and the roadmap steps linked to this design with a
  **Mark Designed** checkbox each (ticked when nothing else is missing; otherwise disabled with what is missing). The
  button says exactly what it approves ("Approve v3 and 2 screens"). Changed screens are approved without a new document
  version.
- Keys (never while typing): J/K screens, [ ] versions, 1–3 device, F Fit/100%, C Compare, N note, Esc back to the board.

URLs: a room's URL is its current chapter's (`/p/<id>/g/<room>/d/<chapter>`; a past chapter's URL opens the room with that
chapter unfolded); `/p/<id>/define` and `/p/<id>/design` open those rooms; `/p/<id>/plan[?stage=…]`, `/p/<id>/build/<view>` (Tickets: `/build/tickets/t/<ticket>`; Agents: `/build/agents/a/<agent>`;
`/build/cto`); the old `/roadmap` and `/work` URLs are replaced by `/plan` and `/build/…`, and Build's old tabs redirect
(`/build/overview` and `/build/merges` → Tickets, `/build/team` → Agents, `/build/team/t/<id>` → that ticket, `/build/team/cto` → CTO).

**Change chips** under a reply (document versions, mockup versions, roadmap changes) are one component (`EditChip`) and
always exactly one row: the label is cut with … (full text in the tooltip) and the version never hides. Build is described
under "How to build a stage body → Build".

## How to build a stage body (the shell's building blocks)
Every page is sidebar + `PageHeader` + body. A stage body puts **the stage's output as the main surface on the left and
its conversation (or details) in a docked column on the right**. Four blocks, each with small props; put the stage's CSS
in `web/src/styles/<stage>.css` (imported once in `main.tsx`), shell CSS lives in `styles/shell.css`.

**`PageHeader`** (`ui/PageHeader.tsx`) — `n`, `title` (the stage name), `titleTip`, `object` ("Chapter 4", a document, a
ticket), `meta`, `views` ({ label, value, options, onChange } → the Segmented view switch), `activity`
(`<HeaderActivity count label onStop? />`), `actions` (secondary controls), `primary` (the one primary Button), `menu`
(`close => <MenuItem…/>`, this page's actions only).

**`StageWorkspace`** (`ui/StageWorkspace.tsx`) — `id` (remembers width and open state per stage view, this browser),
`main`, `column`, `columnLabel`, `columnHeader?`, `defaultWidth?` (360–720, default 440), `defaultOpen?`, `mainLabel?`.
≥ 1180px the column is docked and resizable (drag; on the focused handle ← → 16px, ⇧ 64px, Home/End, Enter hides,
double-click resets); < 1180px it is an overlay. `ColumnToggle { id, label }` is the header button for the same column;
`useWorkspaceColumn(id)` gives `{ shown, setOpen, toggle, width }` (e.g. a chip that opens the column).

**`RoomConversation`** (`components/RoomConversation.tsx`) — `variant` ('full' | 'column'), `onProviders`, `welcome?` (a stage's own card for an empty chapter). It renders the
open room's chapters, messages, activity line, composer and chapter confirm bar. Its header controls are separate exports
for the PageHeader: `RoomParticipants { onSettings }`, `ChapterMenu`, `roomMenuItems({ onBriefing, onSettings })`,
`useRoomActivity()` (→ `{ count, stop }`) and `useRoomShortcuts()` (⌥N; call once per room page). Wrap up opens with
`openWrapUp()` from the store.

**`InboxList`** (`components/Inbox.tsx`) — `stage?` (one stage's items, no headers), `emptyText?`. The rows act in place
(Approve, Confirm, Answer…, Review merge) and `openItem(item)` goes to each item's place. Build's "Needs you" is
`<InboxList stage="build" />`.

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
Rules: the main surface is the stage's output, never a placeholder; one primary action per page; stage-specific
settings go in the page's ⋯; nothing new uses the LEGACY side pane (`DocsPane`; no room uses it any more — `store.hasLegacyPane`). Pane tabs that other code still opens (`setRightTab`) route
explicitly on pages without it: Review → Inbox, Knowledge/Sources → Library, Roadmap → Plan, Documents → the stage's document view (Define's Spec, Design's Document).

### Build (`components/Build.tsx`, `components/build/*`, `styles/build.css`)
The header: `4 Build › <open ticket>`, the view switch **Tickets · Agents · CTO** (amber counts: Build's "n to you", open
CTO questions), "● n agents working", "`main` is n commits ahead · Copy pull command" (only while merged work is not in
the owner's checkout), the **Work mode** switch (turning it off with agents running asks first), ⋯ Build settings.
- **Tickets** (default): the list on the left (340px) grouped by fixed rules in `buildModel.ts` — **Needs you** (the
  ticket has an Inbox item: a merge for the owner, a CTO question that blocks it, an agent of it waiting for input, an
  escalation or a pause for the owner, a failed agent not dismissed and not retried), **Running**, **Queued** (not
  started or paused), **Done**. A row: state glyph, title, the one word that waits on you (merge / answer / reply /
  escalated / failed), then the active agent, output n/3, its running time and the time since the last recorded event
  (amber after 10 minutes, `STALE_AFTER_MS`). The first row, "Needs you in Build", shows `<InboxList stage="build" />`.
  Filter: a case-insensitive substring of the title. J / K open the next / previous ticket.
- **One ticket** (a pull request): title, status, ⋯ (Open in Plan, Resume ticket, **Revert merge…** on a merged
  ticket), meta (attempt/output, roadmap item, spec and design links, branch, merged by…). The **decision bar** is
  pinned above the tabs while anything waits: the merge (reasons once; a note — required to **Send back**; **Approve
  and merge**), the CTO's question (radio form), a worker's request (its reply box), an escalation, a failure. The CTO's
  question and the worker's request are separate cards: no field links them. Tabs: **Summary** (acceptance with QA
  coverage, the CTO's instructions, the worker's report) · **Changes** · **Reviews** (one row per required reviewer from
  `GET /tickets/:id/reviewers`, "not run" included, named by kind or role: "ChatGPT reviewer", "Designer", "Security";
  then checks) · **Agents** · **Log** (attempts › outputs; the procedure as sentences; candidates that did not merge).
  A ticket waiting for a merge decision opens on Changes, every other on Summary.
- **Changes** (`CodeDiff.tsx`): `GET /tickets/:id/diff` is `git diff <base>...<commit>` — three-dot, against the merge
  base with the current base branch (once merged: with the base just before the merge), so work merged since the
  attempt started never shows as deletions. Protected files first; a file opens by default when it is text with ≤ 400
  changed lines and among the first 12, else it loads when opened (`GET /tickets/:id/diff/file`). A patch over 256 KB
  says so above and where it stops. Findings sit under the line their explicit `file:line` names; others at the top of
  their file, or after the files when the file is not in the change.
- **Agents**: the team table (or the Chart toggle) full width in a `StageWorkspace`; an agent's transcript in the right
  column (shown while an agent is open). The reply box shows for a top-level agent that runs, waits for input, or is the
  CTO (`replyBoxShown`). Ticket rows' actions open the ticket in Tickets; the CTO row opens the CTO view.
- **CTO**: the room's message anatomy (avatar, name, time, body; `room-conv`, `chat-inner`, `composer`), status posts as
  CTO messages marked "status update", questions inline where asked and an "n open questions · Answer" bar above the
  composer; **Decisions · Notes** in the right column.

### Inbox (`/p/<id>/inbox`, ⌥0)
One list of explicit kinds from `GET /projects/:id/inbox` (server/http/api-inbox.ts lists which event creates and which
clears each). Grouped by stage (project-wide last), oldest first. A row: kind (amber), title, "Stage › where", age, a
second fact, the one inline action and Open. Decisions and CTO questions answer in place. The browser tab shows
`(n) Project · Assembly Line`.

### Command palette (⌘K)
Go to stages and views, the Inbox, Library sections, Usage, Settings tabs, chapters, documents, screens, roadmap items,
tickets and projects; run commands (Wrap up, Close chapter, New project, Project settings, Work mode, light/dark). Matching
is a case-insensitive substring of each entry's name; sections keep a fixed order and entries their own (no ranking).
From three characters it also lists chat messages that contain the words (the server's full-text search).

## Principles
1. **Structure encodes information.** A frame, glyph, colour or label appears only if it tells you something. Colour in the changes view means added, removed or changed; status colours mean status.
2. **One accent, one primary action per area.** The primary action is the only reverse-video button in its area; other actions are `[ bracketed ]`; links only navigate.
3. **Status words with glyphs.** "Draft", "Approved", "In review" stay words; the glyph (`● ✓ ◐ ✗`) is decoration in a pseudo-element.
4. **Glyphs never change semantics.** Every glyph is CSS `content` (or `aria-hidden`); roles, names and keyboard paths are unchanged.
5. **Plain, active copy.** "Approve version", then the toast "Approved". Errors say what happened and what to do.
6. **Quality floor:** visible 1px accent focus, WCAG AA for every text role in all six variants, 900px and below works, reduced motion is respected.

## Component set (`web/src/ui/`)
Button (primary = reverse video / secondary and danger = `[ bracketed ]` / link / more; sm / md) · IconButton · Field
(label, input, select, textarea, hint, error) · Checkbox (`✓` cell) and Switch (cell track) · Radio · Segmented
(selected cell in the selection colour) · Stepper · Select / Listbox / Combobox / MultiSelect · Menu and Popover
(framed, `▸` active row, `✓` checks, dashed separators, `── ` group labels) · Dialog and Sheet (framed window, `■` title
bar) · Tabs (selected tab in the selection colour, counts in `( )`) · Status (glyph + word) · Avatar (coloured cell) ·
Banner (`!` / `✗` / `i`) · Toast (reverse video) · EmptyState · Tooltip (reverse video) · spinner (braille frames).

Every screen uses only these components and tokens.

## Components and roles (consistency pass, 2026-10-30)
One look per role, everywhere, enforced in code: screens reuse `web/src/ui` and never hand-write a `<button>`, a card,
a meter or an inline style. `test/ui-consistency.test.ts` fails on a raw `<button`, a hand-written `card` class,
`card-row`/`ucard`, a `style={` without a `ui-allow:` comment, `variant="link"`/`"ghost"`, or a hand-drawn meter or
series swatch. If a new screen needs something not listed here, add it to `web/src/ui` and here first.
`test/css-classes.test.ts` fails when a component sets a class that no stylesheet defines (className literals, the static
parts of className templates, and `cx(...)` class arguments; `is-`/`has-` state modifiers aside). A class used only by
JavaScript goes in its `CLASS_HOOKS` list with the reason; any other unstyled class is removed. Text that runs side by side
needs a visible space: a space in the markup, a `gap`, or `MetaLine` for a run of facts, never two spans glued together.

**The component for each job** (`web/src/ui`):
| Job | Component |
|---|---|
| An action | `Button` (primary / secondary / danger / more), `IconButton` |
| Navigation to another place | `LinkButton` (`inline` underlined, `title` strong, `block` for a quote/callout/chip; `wrap` when it must wrap with a sentence) |
| A row in a list or tree | `RowButton` (`selected`, `current`, `expanded`; layout from the caller's class) |
| A table whose rows nest | `TreeTable` (columns in ch with `compact` / `hideBelow`, sections via SectionHeader, group rows with spans, a peek line, keyboard from the shortcut registry) |
| An agent's or ticket's state | `StateGlyph` (`st-<state>`: running, waiting_input, idle, done, failed, stopped, interrupted, attention, cto-*; `claude` for Claude's star) |
| A node of an org chart | `ChartBox` — one fixed size (30ch × 3 single lines: icon · name · state glyph+word / line 2 / line 3), `tone` attention · danger · live · normal · quiet (loud → quiet by a fixed table), full text in the tooltip |
| Boxes on role lanes | `LaneGrid` — a centred top box, a bus line to the column heads, one row per lane; no label margin (each box names its role; rows are named groups for assistive tech); blank empty slots keep columns aligned and connectors pass through them |
| Details of the selected item beside a view | `SidePane` (close, ⤢ full width) + `useSidePane` (Esc in the pane → back to the item, Esc elsewhere → close, ⌥Enter → full width; never while a layer or text field has the key) |
| A ticket's progress | `PhasePipeline` — work › checks › review › merge as dots (`●` done · `◐` now · `▲` needs you · `○` not yet) or words |
| A compact header/toolbar trigger | `Chip` (`inverse` for the "new messages" pill) |
| One choice among cards or compact rows | `OptionCard` (role=radio; `compact`) |
| A framed block | `Card` (title → SectionHeader, or a custom `header`; `sub` second line; `footer`) in a `CardRow` (`cols`) |
| A section heading | `SectionHeader` (`── Title (count)`, meta, actions) |
| A kind label | `Tag` (`warn`, `accent`) |
| A gauge | `Meter` (`value`, `tone`, `size="sm"` for the header) |
| A chart colour | `SeriesSwatch` (provider → series slot) |
| A participant's name | `ParticipantName` (their colour) |
| Empty or failed content | `EmptyState` (`inline`, `error`), `Banner` |

**Buttons, by role** (`Button` `variant`, plus `LinkButton` for navigation):
| Role | Look | Use for | Examples |
|---|---|---|---|
| `primary` | filled, reverse video | the one main action of a view, card or dialog | Approve version · Save settings · Approve merge · Back up now · Answer (question card) |
| `secondary` (default) | `[ bracketed ]` | every other action, including row actions; `pressed` for toggles | Refresh all · Retry · Undo · Edit · History · Sign out · Replace · Mark all seen · Check again · Dismiss · Open (Needs you) · Cancel |
| `danger` | `[ bracketed ]` in the danger colour | destroys or reverses something | Remove · Delete · Revert · Reject (proposal) · Remove participant · End without review · Stop |
| `LinkButton` | underlined (or strong title / block) | navigation to another place only — never an action | Open Work · Show in chat · Message · Worker transcript · All shortcuts · ← Back to document · ← All sources · roadmap links · document chips |
| `more` | `▸ text` / `▾ text` | show or hide more of the same place (`aria-expanded` or `aria-pressed`) | Show changes · Details · Show all 10 · Show ended (2) · Show as table · Show history · Customize |
| `IconButton` | icon only, tooltip = label | toolbar and card-header icons | Refresh (plan card) · Back · More |

There is no "ghost" variant: a quiet labelled button was either an action (secondary) or a disclosure (more). Dialog
footers read secondary actions, then the primary action last on the right; a destructive dialog action is `danger`.

**Section headers** (`SectionHeader`): `── Title (count)`, optional muted meta, actions on the right. Every section in
the panes, Work, Usage, Settings, Finish and dialogs uses it, and so does every card's header. A **sub-heading** inside a
section is `.subhead`: the same type without the rule. Counts are always `(n)` (tabs, headers).

**Cards** (`Card` only): one frame (`--line-strong`, 8px corners, `var(--s-3) 2ch` padding),
header, body (`var(--s-3)` gaps) and an optional footer pinned to the bottom above a dashed rule. Cards that share a row
sit in `CardRow` and stretch to the tallest, so they are the same size. Plan cards use the `sub` line for
"updated … ago" + refresh, in every card.

**Tags** (`Tag`, and the kind labels `ticket`, `merge`, `decision`, `protected`, transcript labels): a small framed chip.
Brackets are reserved for actions.

**Status**: `Status` (glyph + word, status colours only). Org-chart and roadmap glyphs keep their own `✓ ? ✗ ◐ ○` set.

**Tables** (`.table`): small text, strong muted header with a solid rule, dashed row rules, tabular numbers, `.num`
right-aligned. Usage, shortcuts and backups use it; key/value facts use `.kv`/`.ukv`.

**Empty and error states**: an empty area says what goes there and offers the action (`EmptyState`, or the card's empty
block with one action); an error is a `Banner` above the content or a danger status line with a secondary `[ Retry ]`.

**Names**: the provider is "Claude", "ChatGPT", "OpenRouter" (`providerLabel`). "Claude Code" and "Codex" appear only
where the program itself is meant (harness, CLI login). Plan names come from `planLabel` (explicit provider fields only).

**Sidebar**: a room's past chapters are a tree under its stage; the last row is a quiet "Show all (n)" toggle. Long names
end in an ellipsis with the full name as a tooltip.

## Overlays: menus, popovers, selects, pickers, confirmations, tooltips (review of 2026-10-30)

### What was wrong
| Area | Problem |
|---|---|
| Positioning | Panels sit absolutely inside their wrapper. They aren't aligned to the control that opened them (the participant popover opens about 300px left of its avatar), never flip or shift at the edge of the screen, and get clipped by scrolling containers. |
| Focus | Opening a menu with the mouse moves focus to an item, so the first item looks selected ("Briefing" in the ⋯ menu). |
| Selected vs highlighted | A radio dot plus a hover background on the same row makes the mode menu ambiguous. |
| Inconsistent content | Only one ⋯ item has a description. The participant popover puts its "This discussion / Always" scope switch above the fields it applies to, and mixes native dropdowns into a custom panel. |
| Duplicates | The composer has its own recipient picker (`.picker`) and mention list (`.suggest`), each with separate styling and keyboard handling. |
| Native widgets | 13 browser dropdowns (`<select>`), 6 browser `confirm()` boxes and 25 browser tooltips (`title` attributes) look and behave unlike the rest of the app. |

### One overlay system (`web/src/ui/overlay/`)
- **Panels** are framed (`--frame`, 3px corners) with no blur shadow; a thin ring in the desk colour lifts them off the pane.
- **`useAnchoredPosition`** places every panel in a portal with fixed positioning, anchored to its trigger. It supports `bottom-start`, `bottom-end`, `top-start` and `top-end` with a 6px gap. It flips when there is no room, shifts to stay 8px inside the viewport, follows scroll and resize, and caps the panel height at the space available, scrolling inside the panel.
- **`Popover`** (a small form) and **`Menu`** (a list of actions) share it:
  - **Closing:** Escape and outside clicks close them and return focus to the trigger.
  - **Focus on open:** opening with the keyboard (Enter, Space, ↓) focuses the first item, or the selected one. Opening with the mouse focuses the panel itself, so no item looks chosen.
  - **Tab:** closes a menu. In a popover form it moves between the fields.
- **Rows:** every row in a menu, select, listbox or picker uses one visual model:
  - **Highlight:** the scheme's selection colour (`--sel-bg` / `--sel-ink`) with a `▸` cursor in the gutter, on hover or keyboard focus.
  - **Selected:** a `✓` at the trailing edge. Never a background, never a radio dot.
  - **Danger:** danger items use `--danger` text and sit last, after a separator.
  - **Descriptions:** either every item in a menu has one or none does.
- **`Select`** replaces every native `<select>`. It's a button showing the current value, plus a listbox popup with options that can carry secondary text (e.g. model name + ID, effort notes). It supports typeahead, ↑ ↓ Home End, Enter to choose and Escape to cancel, and disabled options with a reason. It looks like the other controls in the app.
- **`Combobox`** is the composer's @mention autocomplete. It uses the same listbox rows; focus stays in the text box and the highlighted row is announced to screen readers (`aria-activedescendant`).
- **`MultiSelect`**, the composer's "To" picker, is the same listbox with check marks, an "Everyone" row and a "Use default" footer action.
- **`confirmAction({ title, body, confirmLabel, danger })`** returns a promise and renders a small `Dialog`. It replaces every `confirm()`.
- **`Tooltip`** appears on hover after 500ms, or immediately on keyboard focus, for icon-only buttons. It is one line in the small text size in reverse video (canvas on ink), and it replaces `title` on interactive controls. `title` remains only for truncated text.

### Specific screens
- **Participant popover** (the avatars in the header):
  - **Layout:** a header with avatar, name, role and provider. Then Model (a Select showing display name with the ID as secondary text) and Reasoning effort (a Select whose options come from the model's list, untested ones marked). Then "Applies to" as a vertical radio group (the two labels do not fit side by side at 320px): **This discussion** or **All discussions in this group**, placed right above the actions. Then Cancel and Save.
  - **Override indicator:** when this discussion overrides the group default, a line says "This discussion uses its own settings" with a "Reset" link.
  - **Role:** "Edit role…" opens the group settings dialog at that participant. The popover holds no role text box.
  - **Placement:** anchored to the avatar clicked, `bottom-end`, 320px wide.
- **⋯ menu:** no descriptions. Items in order:
  1. Briefing
  2. Repository ▸ (a submenu Select of none or each ready repo)
  3. *separator*
  4. Group settings
  5. Providers
  6. Usage
  7. Hide side pane
  8. Appearance ▸ (colour scheme and mode; also in the project menu)
  9. *separator*
  10. End without review (danger)
- **Mode menu:**
  - **Rows:** three radio rows with descriptions and a trailing check mark on the active one.
  - **Settings:** a settings group below a separator, with the turn limit as a number stepper and "Ask before each automatic turn" as a switch.
- **Document ⋯, sources, knowledge, dialogs:** the same Menu, Select and confirmAction. No native widgets remain.

## Type hygiene (kept from the 2026-10-30 typography review)
- **One token system** (`tokens.css`): families, weights (`--w-*`), the scale above, and the feature settings
  `--ff-text` (grid: kerning, ligatures and contextual alternates off) and `--ff-doc` (serif: on).
- **Every component uses tokens.** The only exceptions are `line-height: 1` for vertical centring in buttons and avatars.
- **Code:** ligatures off; italics only where the face has a real italic (JetBrains Mono ships one, used for comments).
- **Rendering:** `font-synthesis: none`, so no faux bold or italic.
- **Tabular figures** only for counters, badges, version lists and number columns.
- **Inline code** inside the document serif is scaled (`--code-inline-doc`) because the mono runs large next to it.
