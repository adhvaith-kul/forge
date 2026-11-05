# Assembly Line — copy guide

Every word the owner reads in the app follows this guide: labels, buttons, headings, empty states, tooltips, errors,
toasts, placeholders, help text and the messages the server returns for display. Model-facing prompts and tool
descriptions are written for models and are not covered (unless their text is shown in the UI).

## Voice

- **Clear, calm, professional.** Write like a well-made commercial product: plain words, no cute phrasing, no
  exclamation marks, no internal jargon.
- **Second person, active voice.** "Approve the merge", "You approve every merge" — not "The merge is to be approved".
- **Short.** One idea per sentence. Lead with what matters; drop words that add nothing ("just", "simply", "actually",
  "please note").
- **Describe what the product does, not how it is built.** No implementation details in the UI.
- **Agents are not people.** Never "someone", "teammate", "person", "who's here", "they'll get back to you". Say
  "agent", "agents in this chat", "the Designer agent". Role names (PM, Tech Lead, Designer, CTO, QA, Security,
  Writer) are roles, used as names.

## Mechanics

- **Sentence case** for every label, button, heading, tab and menu item: "Close chapter", "Plan limits", "Reviews and
  merging". Proper nouns and product names keep their case (Claude, ChatGPT, OpenRouter, GitHub).
- **Fixed verbs** for the same action everywhere: Approve, Reject, Close, Start, Stop, Retry, Edit, Undo, Save, Cancel, Snooze, Unsnooze, Dismiss,
  Delete, Archive, Open, Show/Hide, Add, Remove, Confirm, Skip. Buttons start with the verb; never "OK" or "Yes".
- **No trailing period** on labels, buttons, headings, tooltips that are a phrase, or single-line empty-state titles.
  Full sentences in body text end with a period.
- **Numbers:** digits for counts ("3 chapters", "1 merge waiting"); singular/plural correct; no "(s)". A bare count next to
  a label is a badge, never "(3)".
- **Times:** relative when recent ("2 min ago", "Yesterday"), then "31 Oct" / "31 Oct 2026" (the year only outside the current one); clock times as "9:41 PM"; a full timestamp "31 Oct, 9:41 PM". Never the browser locale's format (`lib.ts` `dayLabel`, `clockTime`, `dateTime`, `timeLabel`).
- **Model names** exactly as the provider reports them, in code style where shown as data (`claude-opus-5-5`); efforts
  capitalised as labels: Low, Medium, High.
- **Keys** written as symbols: ⌘K, ⌥N, ⌥⌘3, Enter, Esc.
- **Paths through the app** use ›: Settings › Accounts, Build › Tickets.
- **Short forms** only where space is fixed: the sidebar's stage status (20 characters) may say "tech design". Everywhere else, write it out.

## Patterns

- **Empty state:** what this area is · what fills it · the action. "No design document yet. The Designer creates it here
  when work begins, with an interactive mockup for each screen."
  When the area is empty because something is switched off, say that first, with the switch: "Work mode is off. Once it
  is on, the CTO creates a ticket for each Ready roadmap step. [Turn on]".
- **Status words on a list row** (Build's tickets): the state as a status, not a bare verb — "Awaiting merge", "Needs
  answer", "Input needed" (Linear's statuses), never "merge" or "answer" alone.
- **Merge box states** (GitHub's): "Waiting for Security" (a required reviewer has not run) · "Merging is blocked" ·
  "Ready to merge"; buttons "Merge without waiting…" / "Merge anyway…" (secondary, confirm) or "Approve and merge".
- **Error:** what happened · what to do. "Couldn't load the roadmap. Check that the app is running, then retry." No raw
  stack traces, no internal codes in the sentence (machine `code` fields stay in the API).
- **Refusal (a rule stopped an action):** the rule in plain words · how to proceed. "This step needs an approved spec
  before it can be Ready. Approve the spec, or mark it Ready without approval and give a reason."
- **Tooltip:** a short phrase naming what the control does or what the value means; sentence case; no period.
- **Hints add information or say nothing.** No hint restates the control or the list beside it ("Ready is set with Mark
  Ready below", "every gate passes" over a list of ✓, "Items you add are approved"). A clause that quotes a value
  appears only when the value is there: never `("")`. A placeholder names what goes in the field ("Step name"); it
  does not repeat keys that visible buttons beside it already offer ("Enter adds, Esc closes" next to Add / Cancel).
- **Confirm prompt:** title states the action as a question ("Delete this note?"); body states the consequence; the
  confirm button repeats the verb ("Delete"), never "Yes". Prefer Undo to a confirm when the action can be taken
  back: Work mode off, Approve vN and Confirm act at once with Undo in their toast ("Turn off Work mode?" is gone).
- **Toast:** past tense, short: "Settings saved", "Merge approved". With Undo: the done fact, then the one button
  "Undo" ("Approved v4  Undo", "Work mode off · 2 agents stopped  Undo", "Chapter confirmed  Undo"); after Undo, the
  reverted fact ("Approval of v4 undone", "Work mode on").

## Glossary (user-facing terms)

| Term | Meaning | Not |
|---|---|---|
| Product, Design, Engineering | The fixed chat for each stage (Define, Design, Plan). Build has the CTO chat. Card title is the name alone. | room, channel, group |
| chat | The stage's single ongoing chat; the generic noun when one is needed ("the Design chat", "Agents in this chat"). | room, channel, conversation, thread |
| chapter | A filed section of a chat: filed with Close chapter (⌥N), which starts the next one. | topic, session, discussion |
| agent | An AI participant (PM, Tech Lead, Designer, CTO, worker, reviewer, QA, Security, Writer). | person, someone, teammate, bot |
| spec | The product specification document. | PRD, living doc |
| design | The design document and its mockups. | UX doc |
| technical design | The Engineering document. | tech doc, RFC |
| roadmap item / step | An item on the roadmap; a step is the smallest item. | task, issue |
| ticket | A unit of Build work for one roadmap step. | job |
| merge | Bringing a ticket's approved change into the project. | PR |
| reviewer | An agent that reviews a change. | — |
| reply | One agent's answer in a chat; "automatic reply" when agents answer each other. | turn, run |
| wrap-up | A summary of a chapter so far, with the knowledge it proposes. | synthesis |
| Work mode | Whether the CTO and its agents may work on a project. | — |
| plan limits | Usage limits of the owner's Claude and ChatGPT plans. | quota |
| Knowledge | Approved decisions and facts the agents rely on. | memory |
| Inbox | Everything waiting for the owner, in one list. Sections say "Needs you"; counts say "n to you"; buttons are verbs (Approve, Confirm, Answer…). | Review, waiting for you, notifications |
| decision request | An agent's question to the owner with explicit options; shown as "Decision" in the Inbox. | open question, decisions needed |
| Library | Knowledge, every document with its versions, and sources. | — |

## Banned in UI text

room · channel · conversation · group · discussion (say chat or chapter) · participant (say agent) · run · turn · epoch · node · root · payload · session id · seq · synthesis · synthesizer · participant id ·
ticket id and branch names (except as labelled data: Summary › Details in a ticket) · bracketed ids in generated sentences (name the record by its title; agents get ids from structured fields) · worktree (except in Build details) · endpoint · token (except usage tokens) · "the model"
(say the agent's role) · "LLM" · "AI" as a noun for an agent.
