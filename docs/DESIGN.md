# Founders Office design system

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
