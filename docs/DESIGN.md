# Assembly Line design system

**Direction (owner, 2026-10-30): a calm, professional tool.** It should feel like Linear or Things: neutral, crisp, dense but airy, content first. Components are our own small set built on design tokens in plain CSS, with no UI library. Guidance follows Anthropic's `frontend-design` skill, tempered for a tool used all day: restraint over aesthetic risk.

## Brief
- **Subject:** a workspace where one founder runs product and architecture discussions with GPT and Claude, and turns them into specifications and approved decisions.
- **Audience:** one expert user, many hours a week, on a 13–15" MacBook. Light and dark mode.
- **Primary job:** read and steer long technical conversations, and keep the resulting document and decisions trustworthy.

## Tokens

### Colour (cool neutrals, one accent; status colours only for status)
| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#FFFFFF` | `#16181C` | Chat and document surfaces |
| `--surface` | `#F5F6F8` | `#1C1F24` | Sidebar, composer well, secondary panels |
| `--line` | `#E2E5EA` | `#2B3038` | Hairlines and dividers (1px) |
| `--ink` | `#1A1D23` | `#E7E9EC` | Primary text |
| `--ink-2` | `#5B6370` | `#9BA3AE` | Secondary text and metadata |
| `--accent` | `#2E4FA3` | `#8AA4F0` | Primary actions, selection, focus ring, links |
| `--approved` | `#2D7A4F` | `#6CC193` | "Approved" state only |
| `--draft` | `#9A6A12` | `#E0B256` | "Draft" / awaiting review only |
| `--danger` | `#B4381F` | `#F08A73` | Destructive actions and errors only |

Owner messages use `--accent` at 7% on canvas. Participant colours appear only on avatars and names. They come from a fixed muted set: slate-blue, teal, plum, ochre, moss, brick.

### Type: IBM Plex, one superfamily with three clear roles
- **IBM Plex Sans:** UI and chat. It's technical and precise without being the default SaaS face.
- **IBM Plex Serif:** document body and document headings only. The document pane reads like a typeset specification. This is the one memorable element.
- **IBM Plex Mono:** code, IDs and SHAs only, never as a decorative label face.

Fonts are bundled locally (`@fontsource/*`, OFL), with no network fetch. The CSP is unchanged.

| Role | Size / line height | Weight |
|---|---|---|
| UI small (metadata, hints) | 12 / 16 | 400 |
| UI base (controls, lists) | 13 / 18 | 400, 500 for emphasis |
| Chat body | 15 / 24 | 400 |
| Title (group, dialog) | 16 / 22 | 600 |
| Document body (serif) | 16 / 27, max 68ch | 400 |
| Document H1 / H2 / H3 (serif) | 26/32, 20/28, 17/24 | 600 |

Use sentence case everywhere: no all-caps labels, no tracked-out eyebrows.

### Space, shape, depth
- **Spacing:** a 4px base step, mostly 8 / 12 / 16 / 24 / 32.
- **Corner radius:** 6px for controls, 8px for owner bubbles, popovers and menus, 12px for dialogs. Messages from agents and documents have no radius because they aren't boxed.
- **Shadows:** only on things that float (menus, popovers, dialogs, toasts). Everything else is separated by a 1px line or a surface change.
- **Motion:** only in response to the user (open, expand, confirm), 120–160 ms, and `prefers-reduced-motion` is respected.

## Layout
```
┌ Sidebar (surface) ┬──── Chat (canvas) ──────────────┬─ Pane (canvas) ─┐
│ Projects          │ # Group  Topic        ⓐⓑ Mode ▾ │ Review Docs …   │
│  # Group          │─────────────────────────────────│ Document title  │
│    Discussion     │  GPT  Product Manager   10:41   │ Draft  [Approve]│
│    Discussion     │  Agent text, unboxed, 15/24,    │                 │
│                   │  max ~72ch                      │ Serif body,     │
│                   │                 ┌ owner bubble ┐│ 68ch measure    │
│                   │                 └──────────────┘│                 │
│                   │ ─ activity line ─────────────── │                 │
│                   │ [ composer well              ] │                 │
└───────────────────┴─────────────────────────────────┴─────────────────┘
```
- Everything is left-aligned except the owner's bubble, which sits to the right.
- Agent messages are not boxed. A name line, then text on the canvas, separated by spacing, never by cards.
- Chat text is capped at about 72 characters per line and the document at about 68.

## Principles
1. **Structure encodes information.** A border, colour, badge or label appears only if it tells you something. There are no decorative chips, gradients or coloured side bars, except in the changes view, where colour means added, removed or changed.
2. **One accent, one primary action per area.** Each area has at most one accent-coloured button.
3. **Status words, not status decoration.** "Draft", "Approved" and "Needs review" are short words in their status colour, not pills on everything.
4. **Quiet chrome, loud content.** Controls use neutral colours until hovered or focused; content gets the contrast.
5. **Plain, active copy.** "Approve version", then the toast "Approved". Errors say what happened and what to do.
6. **Quality floor:** visible keyboard focus, WCAG AA contrast, 900px and below works, and reduced motion is respected.

## Review against generic defaults
- **Font:** I rejected Inter or system UI as the default choice for this kind of app. Plex fits spec and architecture work, and its serif gives documents their own voice.
- **Colour:** I avoided the cream-and-terracotta and dark-with-acid-accent clichés. Cool neutrals with an ink-blue accent are calm, and the colour stays meaningful because it is used sparingly.
- **Layout:** I avoided the "SaaS card kit" (everything boxed with identical radii and shadows) by unboxing agent messages and documents.
- **Chrome:** I removed the generated-page habits: uppercase labels, eyebrow text, middle-dot joined metadata (metadata becomes separate spaced items) and monospace labels.

## Component set (`web/src/ui/`)
Button (primary / secondary / ghost / danger; sm / md) · IconButton · Field (label, input, select, textarea, hint, error) · Checkbox and Switch · Menu (dropdown with items, sections and descriptions) · Popover · Dialog and Sheet · Tabs · Status (Draft / Approved / Needs review / Error) · Avatar · Banner · Toast · EmptyState.

Every screen uses only these components and tokens. A one-off style needs a comment saying why.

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
- **`useAnchoredPosition`** places every panel in a portal with fixed positioning, anchored to its trigger. It supports `bottom-start`, `bottom-end`, `top-start` and `top-end` with a 6px gap. It flips when there is no room, shifts to stay 8px inside the viewport, follows scroll and resize, and caps the panel height at the space available, scrolling inside the panel.
- **`Popover`** (a small form) and **`Menu`** (a list of actions) share it:
  - **Closing:** Escape and outside clicks close them and return focus to the trigger.
  - **Focus on open:** opening with the keyboard (Enter, Space, ↓) focuses the first item, or the selected one. Opening with the mouse focuses the panel itself, so no item looks chosen.
  - **Tab:** closes a menu. In a popover form it moves between the fields.
- **Rows:** every row in a menu, select, listbox or picker uses one visual model:
  - **Highlight:** a `--surface` background on hover or keyboard focus.
  - **Selected:** a check mark at the trailing edge. Never a background, never a radio dot.
  - **Danger:** danger items use `--danger` text and sit last, after a separator.
  - **Descriptions:** either every item in a menu has one or none does.
- **`Select`** replaces every native `<select>`. It's a button showing the current value, plus a listbox popup with options that can carry secondary text (e.g. model name + ID, effort notes). It supports typeahead, ↑ ↓ Home End, Enter to choose and Escape to cancel, and disabled options with a reason. It looks like the other controls in the app.
- **`Combobox`** is the composer's @mention autocomplete. It uses the same listbox rows; focus stays in the text box and the highlighted row is announced to screen readers (`aria-activedescendant`).
- **`MultiSelect`**, the composer's "To" picker, is the same listbox with check marks, an "Everyone" row and a "Use default" footer action.
- **`confirmAction({ title, body, confirmLabel, danger })`** returns a promise and renders a small `Dialog`. It replaces every `confirm()`.
- **`Tooltip`** appears on hover after 500ms, or immediately on keyboard focus, for icon-only buttons. It is one line in the small text size on an ink background, and it replaces `title` on interactive controls. `title` remains only for truncated text.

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
  6. Hide side pane
  7. *separator*
  8. End without review (danger)
- **Mode menu:**
  - **Rows:** three radio rows with descriptions and a trailing check mark on the active one.
  - **Settings:** a settings group below a separator, with the turn limit as a number stepper and "Ask before each automatic turn" as a switch.
- **Document ⋯, sources, knowledge, dialogs:** the same Menu, Select and confirmAction. No native widgets remain.

## Typography review (2026-10-30)

**Decision (owner, 2026-10-30):** keep IBM Plex for now and revisit later. The three alternative directions that were reviewed (A, B, C) were removed. The hygiene fixes below apply to the Plex set and stay.

### Findings (current IBM Plex set)
1. **The voice reads as "default techy".** Plex Sans is a corporate engineering face. At 13–15px on macOS its wide, mechanical letters make the UI feel like a developer console rather than a calm workspace.
2. **No real scale.** There were 10 different small sizes (10, 11, 11.5, 12, 12.5, 13, 14 and 15px) and line heights in three units (px, unitless, em). Chat headings were em-relative (1.25 / 1.12 / 1em), so they barely stood out from the body text.
3. **About 30 values bypassed the tokens.** Raw font sizes, line heights and font shorthands were scattered across app.css, base.css and ui.css, plus 54 raw font-weight numbers.
4. **No tracking.** Small text (11–12px) and large headings (20–26px) used the same letter spacing as body text, so small labels looked cramped and headings loose.
5. **Code was set inconsistently.** Inline code was a fixed .88em in both chat and documents, but a mono face sets larger than a sans or serif at the same size, so code inside sentences looked oversized and patchy. Code-block sizes varied between 12, 12.5 and 13px. Ligatures weren't turned off for code.
6. **Faux italics.** Code comments were italicised although no mono italic was bundled, so the browser slanted the upright letters.
7. **Tabular figures applied too widely.** In some faces, tabular figures also widen commas and full stops (seen with Schibsted: "1 , 200"). Chromium also sets list numbers ("1.") in tabular figures by default.
8. **Fallbacks and features.** Fallback stacks were minimal, only kerning was enabled, optical sizing and `font-synthesis: none` weren't set, and loading was the browser default.

### Fixed (type-system hygiene)
- **One token system** (`tokens.css`) covering families, weights (`--w-*`), a nine-step scale, tracking for every role (`--track-*`), and the feature settings `--ff-text`, `--ff-doc` and `--ff-code`.
  - **Scale:** micro, small, UI, title, chat, chat h2/h3, document body and h1–h3, plus a relaxed UI line height.
  - **Code sizes:** code and code-small, plus inline-code ratios set separately for chat and for documents.
  - **Every component uses tokens.** The only exceptions are `line-height: 1` for vertical centring in buttons and avatars.
- **Code:** ligatures off and no synthesized italics.
- **Rendering:** `font-synthesis: none` and `font-optical-sizing: auto` (the document serifs have optical sizes).
- **Tabular figures** are used only for counters, badges and version lists. List numbers are forced to proportional figures.
