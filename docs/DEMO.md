# Full-lifecycle demo: Recipe Planner

`scripts/demo-live.ts` takes a fresh project from the first Product chat to merged code in the running app, so you can see
how well a new project is supported end to end. It pauses only where you decide. Each stage prints what it will do, the
decisions it will ask of you and an estimate of model turns, and does nothing that calls a model without `--yes`.

The project: **Recipe Planner**, a small web app (weekly meal planner, recipe picker, combined shopping list) on a tiny
TypeScript library. Local only: no server, no database. The demo repo is a throwaway git repo in `<data dir>-demo2/`
(library in `src/lib`, a static page in `web/`, tests with `node --test`, a `package.json` with no dependencies).

## Running it

```sh
node scripts/demo-live.ts setup --yes        # no model calls
node scripts/demo-live.ts product --yes
node scripts/demo-live.ts design --yes
node scripts/demo-live.ts engineering --yes
node scripts/demo-live.ts build --yes
node scripts/demo-live.ts run config --yes   # the explicit run configuration (build the page, serve web/ on :4380)
node scripts/demo-live.ts run start --yes    # run main from the app's own checkout; prints the address to open
node scripts/demo-live.ts run stop --yes     # (run status | run logs are read-only; --ticket <id> runs a ticket's output)
node scripts/demo-live.ts off --yes          # when you are done
```

When a stage stops for you, it prints the link to open and the command to run. After you decide, re-run the same stage.
Finished steps are recorded in `<data dir>-demo2/state.json`, so a re-run continues where it stopped and never sends a
message twice. `status` and `decisions` are read-only; `decisions` lists everything waiting for you, with ids.

| Decision | In the app | Or here |
|---|---|---|
| Confirm a chapter | the chapter's banner in its chat | `confirm-chapter <id> [--title …] [--summary …] [--skip]` |
| Approve a document version | the document pane | `approve-doc <id> [--version N]` |
| Approve or reject Knowledge | Review | `knowledge approve\|reject <id…\|all>` |
| Mark steps Ready | Plan | `ready <id…>` or `ready --eligible` |
| Decide a merge | Build › Tickets › the ticket's decision bar | `merge <ticketId> approve [--note N]` or `merge <ticketId> reject --note N` (a rejection needs the note: the worker gets it as findings) |
| Answer the CTO | Build › CTO | `answer <questionId> --option N \| --text "…"` |
| Revert a merge | Build › Tickets › the merged ticket's ⋯ | `revert <ticketId>` |

## The stages

**Setup** (no model calls). Archives the old "Recipe Planner" (it is not deleted), creates the new project with its
charter and its Product, Design and Engineering chats, creates the demo repo and connects it to the three chats and the
CTO. Build settings: the GPT reviewer (gpt-6.1-sol, medium); QA, Security and the Writer on; check command
`node --test`; the CTO merges eligible changes; `package.json` stays protected, so changes to it wait for you.

**Product** (the Product chat; about 12–20 agent turns). @PM and @TechLead scope the MVP, @PM writes the spec and the
agents plan the roadmap: steps linked to spec sections and marked specified, UI steps marked "has a UI", one integration
step marked "needs a technical design", and one step that adds a start script to `package.json`. Chapter 1 closes and
@PM proposes its title and summary. Chapter 2 settles one open question (combining quantities in different units), with
@Designer joining from the Design chat as a guest; the rule goes into the spec and is proposed as Knowledge.
*You:* confirm both chapters, approve the spec, approve or reject the Knowledge.

**Design** (the Design chat; about 6–10 agent turns). @Designer writes the design document and three mockups (week,
recipe picker, shopping list) and links the UI steps to it; @PM reviews it against the spec. After you approve the
design, @Designer marks the UI steps designed. The chapter closes.
*You:* approve the design, confirm the chapter.

**Engineering** (the Engineering chat; about 5–8 agent turns). @TechLead writes the technical design for the flagged
step and links it, then sizes the steps and sets their dependencies; @PM checks them against the spec. The chapter
closes. *You:* approve the technical design, confirm the chapter, mark the first batch of steps Ready (each is checked
against its gate first).

**Build** (the CTO chat and its agents; roughly 5–8 agent runs per step). Work mode goes on and the CTO is asked to plan
and start. The script then reports each change: tickets and their phases, QA's failing tests first, workers and their
sub-agents, reviews (the GPT reviewer; the Designer on UI tickets; Security when `package.json` changes), merges by the
CTO or by you, and the Writer's docs ticket after merges. It stops when something waits for you, and when the work is
done it tells you whether more steps can be marked Ready. *You:* merges that wait for you, questions or escalations,
further batches of Ready.

## What each feature is shown by

- [ ] **Stage chats** — Product, Design and Engineering chats with their lead and member agents (all stages).
- [ ] **Chapters** — close chapter, the lead's proposed title and summary, confirm / edit / skip (Product ×2, Design, Engineering).
- [ ] **Guests** — @Designer joins the Product chat's second chapter.
- [ ] **Documents, versions, approvals** — spec, design and technical design, edited across versions, approved by you.
- [ ] **Knowledge** — the unit-combining rule, proposed by @PM, approved or rejected by you.
- [ ] **Mockups** — three linked screens on the design document (Design › Mockups).
- [ ] **Roadmap gates** — specified (spec link), designed (approved design), technical design (approved tech link), Ready (spec approved); `decisions` shows what each step still misses.
- [ ] **Plan** — the full roadmap with stage filters (`/p/<id>/plan`).
- [ ] **Build tabs** — Overview, Team, Tickets, Merges, CTO.
- [ ] **Team chart and table** — the CTO, workers, sub-agents, QA, reviewers and the Writer as they run.
- [ ] **QA** — failing tests written before the worker's change; the check command `node --test`.
- [ ] **Reviewers** — the GPT reviewer on every ticket, the Designer on UI tickets, Security on the `package.json` step.
- [ ] **Merges, both paths** — the CTO merges eligible tickets; the `package.json` ticket waits for your merge.
- [ ] **Writer** — a docs ticket after merges.
- [ ] **Revert** — `revert <ticketId>` (or the merged ticket's ⋯ in Build › Tickets) on any merged ticket; its step goes back to Ready.
- [ ] **Run the product** — `run config`, `run start` (setup, health check, running at the printed address), `run logs`, `run stop`; `--ticket <id>` runs a ticket's output next to main.
- [ ] **Usage** — model usage per project (`/usage`).
- [ ] **Activity view** — each reply's "Reasoning and activity" in the chats, and each agent's transcript in Team.

## Notes

- A new chapter does not inherit its chat's repo connection; the script reconnects the repo to every chat's current
  chapter before each stage and after each chapter closes.
- The script reads agent handles from the app, never hard-coded names, and waits only on explicit fields (run, chapter,
  document, roadmap, ticket and merge states), never on what an agent wrote.
- Options: `--port <n>` (default 4317), `--minutes <n>` (how long `build` watches, default 90), `--reviewer-model <id>`
  for setup. `AL_DATA_DIR` moves the data dir (and with it the demo folder).
