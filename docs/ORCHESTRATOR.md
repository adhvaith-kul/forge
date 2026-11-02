# Implementation orchestrator and the roadmap contract

Status: **draft for owner review** (2026-10-30).
- **§2 (the roadmap contract):** what the roadmap will be built against.
- **§3–§6 (the CTO, the org chart, harnesses and terms):** the orchestrator design, based on research done 2026-10-30. Sources are listed at the end.

## The assembly line
```
Discuss ──▶ Spec ──▶ Roadmap ──▶ Orchestrator ──▶ Tickets ──▶ Agents build ──▶ Review ──▶ Merge
(groups)   (living   (phases,    (Claude Code,    (per item)  (branches/      (agent +    (policy)
            document,  features,   Work mode)                   worktrees)      owner)
            approved)  steps)                                                         │
   ▲                      ▲                                                            │
   └──── discussions ─────┴──────────── status + evidence flow back ◀──────────────────┘
```

## 1. Orchestrator summary
- **Work mode:** a per-project mode the owner switches on explicitly. Ordinary discussions stay read-only.
- **The CTO:** one persistent coordinating agent per project, analogous to a company CTO. It plans, delegates, reviews, reports and asks questions, and rarely writes code. See §3.
- **Workers:** implement tickets. Each worker has its own git worktree and branch.
- **Reviewers:** check workers' output before it reaches the owner.
- **Who owns the processes:** the app starts, watches and stops every agent. The CTO asks the app to do these things through tools; it never spawns processes itself.
- **What the owner sees:** an org chart tab with every agent live (§4), a usage dashboard, and a Review/"Needs you" inbox.
- **Merges:** the owner approves every merge by default. Auto-merge happens only if the owner sets an explicit policy flag.

## 2. Roadmap contract (binding for the roadmap now and for the orchestrator later)

### 2.1 Items
A project has exactly one roadmap. It is a tree of **items**:

| Field | Meaning |
|---|---|
| `id` | Permanent ID (`rm_…`). Never reused. Tickets, PRs and events refer to items by it. |
| `projectId` | Owning project. Roadmaps never cross projects. |
| `parentId` | `null` for a phase. |
| `level` | `phase` › `feature` › `subfeature` › `step`. A child is always exactly one level below its parent. |
| `title`, `summary` | Short name and one-paragraph description. |
| `order` | Position among siblings. Reordering never changes `id`. |
| `status` | See §2.2. |
| `acceptance` | Ordered list of acceptance criteria (text). Needed before an item can be **Ready**. |
| `dependsOn` | IDs of items that must be Done first. |
| `hasUi` | Explicit flag: the item has a user interface, so it passes through Design (status **Designed**) before Ready. Changeable only while Planned or Specified. |
| `needsTechDesign` | Explicit flag: its architecture must be agreed first, so Ready needs a `tech` link to an approved technical design (written in the Engineering room). Set by the owner or a discussion model; changeable only while Planned or Specified. |
| `links` | Typed references: `spec` (document ID + section path + version), `design` (a design document ID + optional section; the approved version is recorded when the item becomes Designed), `tech` (a document of kind `tech` + optional section; its approved version is recorded when the item becomes Ready), `knowledge` (item ID), `message` (message ID), and `ticket`, `pr`, `commit`. |
| `createdBy` | `owner`, a participant ID, or `orchestrator`. |
| `blocked` | `null`, or an explicit marker `{reason, since, ticketId, questionId, questionIds, target, documentId, section, messageId, detail}` set when Build cannot go on with the item (§2.2a; migration 24). |

### 2.2 Statuses and who may set them
Only **leaf items** (items with no children) store a status. A parent's status is **derived** by fixed rules:
- **Done:** every child is Done or Dropped, and at least one is Done.
- **Dropped:** every child is Dropped.
- **In progress:** any child is In progress, In review or Done (and the parent isn't Done).
- Otherwise the parent shows the least-advanced status among its children.

| Status | Meaning | Who may move an item into it |
|---|---|---|
| **Planned** | Agreed direction, not yet specified | Owner; discussion models |
| **Specified** | Has acceptance criteria and a linked spec section | Owner; discussion models (only if those exist) |
| **Designed** | Has a UI and a linked design document with an approved version (items without a UI skip it) | Owner; discussion models, e.g. the designer (only if those exist) |
| **Ready** | Approved for implementation: the linked spec has an approved version, and a UI item is Designed | **Owner only** |
| **In progress** | A ticket is being worked on | Owner (until the orchestrator exists); orchestrator, when it starts a ticket |
| **In review** | Work is awaiting review or merge | Owner (until then); orchestrator, when a PR or merge request opens |
| **Done** | Merged and its checks passed | Owner; orchestrator only with evidence: merge commit plus passing checks |
| **Dropped** | No longer planned | **Owner only** |

- **Reopening:** only the owner can move an item out of Done or Dropped.
- **Moving back a step:** discussion models may move Specified back to Planned and Designed back to Specified. Nothing else moves backwards without the owner, except one orchestrator move: In progress / In review → Ready, only together with a `blocked` marker (§2.2a).
- **What models may edit:** discussion models may edit, reorder, add children to, or link only items whose own or derived status is still Planned, Specified or Designed. Anything Ready or later belongs to the owner, or the orchestrator.
- **Approval gates (owner decision 2026-10-31, "per feature, approvals gate"):** every forward move out of Planned, Specified or Designed checks what it needs, for every actor **including the owner**:
  - → Specified: acceptance criteria and a `spec` link.
  - → Designed: that, plus "has a UI" and a `design` link to a document of kind `design` that has an approved version.
  - → Ready (or any later status, so skipping is gated too): acceptance criteria, a `spec` link whose document has an approved version, and — with a UI — status Designed with its design still approved; and — flagged `needsTechDesign` — a `tech` link to a document of kind `tech` that has an approved version (owner decision 2026-10-31: the gate applies only to flagged steps).
  - Refusals name everything missing (`Can't mark "X" Ready yet: it needs …`); `GET /roadmap/items/:id/gate?status=` returns the same list before trying.
  - Not gated: moving back, Dropped, and the orchestrator's pipeline from Ready on (In progress, In review, Done with evidence). The merge revert moves Done back to Ready, which is a backward move.
  - New items always start Planned (they cannot have the approvals a later status needs).
  - **Override:** the owner may mark an item Ready without its approvals (the technical design included) through a separate action (`POST /roadmap/items/:id/ready-override {reason}`), with a required reason. It is recorded as its own event (`ready_override`, evidence lists what was missing) and shown in the history as "marked Ready without approval".
- **Document kinds:** documents have an explicit kind, `spec` (default), `design`, `tech` (the Engineering room's technical design) or `other`; the owner can change it (`PATCH /documents/:id {kind}`), `create_document` takes an optional kind.
- **Enforcement:** these rules are enforced by the app for each kind of actor. A prompt cannot widen them.

### 2.2a Blocked: Build → Define feedback (2026-11-01)
When Build cannot go on with a step, the item gets an explicit **`blocked` marker** next to its status, and the problem goes
back to where it can be fixed. Code: `server/core/roadmap.ts` (`BLOCK_TRANSITIONS`, `Roadmap.block`, `Roadmap.resolveBlock`),
`server/orchestrator/feedback.ts` (the tool, the answers, ticket cancellation).

**Why a marker, not a status.** "Blocked" is not a further step on the Planned → Done line: an item is blocked *at* a
status (Ready waiting for the owner; or In progress while its ticket keeps running, for a spec issue). A `blocked` status would
lose where it was and would need its own rules for every gate, derivation (§2.2 parent rules), stage (§2.6) and Next up. As a
field, every existing rule keeps working unchanged; the marker adds three explicit effects: Plan's **Blocked** view includes it,
`ticket_create` refuses it, and the orchestrator cannot start it (Ready → In progress is refused while blocked).

**The one transition table** (`BLOCK_TRANSITIONS`):

| Trigger | Who | From | Status after | Marker |
|---|---|---|---|---|
| Ticket escalated by the CTO (`ticket_update escalate_reason`) | orchestrator | Ready, In progress, In review | **Ready** | `escalated` + ticket + Inbox question |
| Attempt 2 failed (terminal failure → escalation) | orchestrator | Ready, In progress, In review | **Ready** | `attempts_failed` + ticket + Inbox question |
| Step ticket cancelled while its item is In progress / In review | orchestrator | In progress, In review | **Ready** | `cancelled` + ticket (no question; the owner resolves it from Plan) |
| `spec_issue_raise` (the CTO) | orchestrator | Ready, In progress, In review | unchanged (a running ticket goes on; the CTO decides) | `spec_issue` + ticket (if open) + room message + Inbox question |

| Owner's resolution (option of the Inbox question, in this order) | Needs | Status after | Open ticket of the item |
|---|---|---|---|
| **Clarify the requirement** | the clarification (text) | **Specified** (back through the gates; the rooms update the documents) | cancelled |
| **Relax an acceptance criterion** | the new acceptance criteria (`acceptance: [...]`) | **Ready**; when its ticket is kept: **In review** (rework that has not reached review yet: **In progress**) | **kept** (below): a finished output is rechecked; rework in progress goes on; an approved output waiting to merge stays mergeable; otherwise cancelled |
| **Change the approach** | — | unchanged (Ready) | an escalated ticket is cancelled; a running one goes on |
| **Drop the item** | — | **Dropped** | cancelled |

- **What Relax keeps (owner decisions, 2026-11-01).** The criteria only get looser, so work already done is not thrown
  away. Relax looks at the item's open step ticket and keeps it by its phase (`feedback.ts relaxKeep`, the table row's
  `keep` in `roadmap.ts BLOCK_TRANSITIONS`), using explicit fields only:
  - **Mergeable** — `awaiting_merge` (every reviewer approved its output): it is **not** reviewed again and stays
    mergeable as it is; its merge candidate (`ready_to_merge` / `awaiting_owner`) is kept. The item goes to **In review**.
    The merge was held while the item was blocked; once the block is cleared the CTO (eligible) or the owner merges it.
  - **Continue** — `working` on a later output: rework after findings (output > 1) or attempt 2's worker, paused or not.
    It is **not** cancelled: the worker goes on, and its next output is reviewed against the new criteria (reviewers read
    the item's criteria when their round starts). The item takes the ticket's own status: **In review** once the ticket
    has reached review, otherwise **In progress**.
  - **Recheck** — a *finished output* in any other phase past the worker (`checking`, `reviewing`, `escalated` or
    `cto_revision`, paused or not; its current output, by the ticket's attempt and output counters, is recorded in
    `ticket_outputs`: `attempts.ts RECHECK_FROM`, `feedback.ts hasFinishedOutput`). The item goes to **In review**, the
    ticket gets the event **`recheck`** (phase → `checking`, pause cleared, same attempt and output, no rework), and the
    existing path runs again — the checks, then a review round against the new criteria, then merge readiness. A merge
    candidate of that output that was waiting is superseded until the new verdict; a worktree the failed attempt removed
    is restored on its kept branch at the recorded output commit; only the ticket's latest review round decides.
  - Anything else — not started, or attempt 1's worker still producing its first output — is cancelled as before.

  The CTO's event names the kept ticket and how (`kept: {ticketId, as: 'recheck' | 'continue' | 'mergeable'}`;
  `recheckedTicket` is still set for a recheck). Clarify and Drop still cancel; Change the approach is unchanged.
- An item already blocked keeps its first marker; a later escalation still moves it back to Ready (the row's status), and its
  question is **linked to the same block** (`blocked.questionIds`, the first question first). Every question the app asks with
  the block options about a blocked item is linked this way. Answering any one of them resolves the block; the other open ones
  are closed with the explicit status **`superseded`** (`superseded_by` = the answered question, migration 26), leave the
  Inbox, and an answer to them is refused (409, naming the question that was answered). The CTO's `question_answered` event
  lists them (`supersededQuestions`).
- Resolving clears the marker, applies the row, links the saved answer (`knowledge` link, see below) and only then cancels (or,
  for Relax, keeps — see above) the ticket, so the cancel does not block it again. The CTO is woken (`question_answered` with `resolution`, or `block_resolved`).
- The owner resolves by answering the question (`POST /cto/questions/:id/answer {option, text?, acceptance?}`) or from the item
  (`POST /roadmap/items/:id/resolve-block {resolution, text?, acceptance?}`; a block with an open question is routed to that
  answer, so the question never stays open alone). A blocking question needs one of its options and that row's needs; a refused
  answer leaves the question open.
- **Relax prefill.** A blocking question carries its block in the Inbox (`cto_question.block`) and in the CTO view
  (`questions[].block`): the item, the reason, the target and the item's **current acceptance criteria**, so the answer form
  prefills an editable list. The server rule is unchanged: the answer's `acceptance` replaces the list.
- **Clarify posts to the room.** Besides saving the answer as knowledge, "Clarify the requirement" posts the owner's answer as an
  **owner message** into the open chapter of the room that owns the block's document, addressed to that room's lead (explicit
  target, a normal model reply) so it updates the document. Which room, by a fixed rule: a spec issue's `target` (spec → Product,
  design → Design, tech → Engineering); otherwise (escalations) the Product room when the item has a `spec` link, else the
  Engineering room. The message (`meta.clarification`) is linked on the item (`message` link) and named in the CTO's event
  (`roomMessageId`). It is posted after the resolution is recorded; a project without that room only skips the post.
- **Merges are held while blocked.** A ticket whose roadmap item has an open block (any reason, a spec issue included) is not
  merged until the owner resolves it: `merge_ticket` refuses with `blocked` (naming the block and the question that clears it),
  an owner approval is refused (409), a queued merge request does not run, and the change is not offered to the owner as a
  merge decision (Inbox, Review, the stage summary's count); Build's merge list shows it with `heldBy`. The approved output
  waits as it is: once the block is resolved without cancelling the ticket (Change the approach), it is mergeable again with
  no rework. Dependent steps already wait: a step's ticket is cut only when its dependencies are Done. No toggle.
- Events: `block` (orchestrator) and `unblock` (owner, evidence `{resolution, blocked, questionId, knowledgeId, answer}`); neither is undone.

**Raising an issue (`spec_issue_raise`, CTO tool).** Arguments are explicit: `item_id`, `target` (`spec` | `design` | `tech`),
`document_id`, optional `section`, `text`. The document must be one of the item's own links of that type; the section must
exist in the document's current version and be the link's section or inside it (path prefix `A > B`); omitted, it is the
link's section. Effects: a message **attributed to the CTO** (`meta.specIssue`) in the open chapter of the room that owns the
target (spec → Product, design → Design, tech → Engineering; room agents read it in their context like any message), a
`message` link on the item, the `spec_issue` block, and an Inbox question with the four options. Refused when the item is not in
Build or already blocked.

**Workers' gaps.** The worker report has a typed `spec_gaps` list (`item_id`, `target`, `section`, `text`; the item must be
the ticket's) next to the free-text `known_gaps`. Each output with gaps wakes the CTO with `spec_gap_reported` carrying them as
data; the CTO may then call `spec_issue_raise`.

**Answers become knowledge.** Every answer to a CTO question (escalations and spec issues included) is saved as approved
knowledge of kind `decision` (question, chosen option, the owner's note, new criteria, the item), the same way room decision
answers are (`core/decisions.ts`), so every room's briefing includes it.

### 2.3 Events: the full history
Every change is an append-only **roadmap event**:

| Field | Meaning |
|---|---|
| `id` | Event ID |
| `itemId` | The item it changed |
| `actor` | `owner`, a participant ID, or `orchestrator:<run>` |
| `action` | `create`, `update`, `move`, `status`, `link`, `delete`, `restore`, `undo`, `ready_override`, `block` or `unblock` (§2.2a) |
| `before`, `after` | The item before and after the change |
| `reason` | Why it changed (one line) |
| `evidence` | What it came from: message ID, ticket ID, PR URL, commit SHA or check results; for gated moves, the approved spec/design versions relied on (`specApproved`, `designApproved`) |
| `at` | Timestamp |

- **Undo** writes the inverse change as a new event. History is never rewritten.
- **Delete:** the owner can delete any item. Models can delete only items that are still Planned and that a model created in the same discussion. Anything else, they ask the owner.

### 2.4 Discussion model tools
- `roadmap_read`: the whole tree, or one branch of it.
- `roadmap_add_item`: add an item under a parent.
- `roadmap_update_item`: change title, summary, acceptance criteria, dependencies, `has_ui` or `needs_tech_design`.
- `roadmap_move_item`: reorder, or move to another parent at the same level.
- `roadmap_set_status`: only the transitions §2.2 allows models (planned ↔ specified ↔ designed, one step, gated forward).
- `roadmap_link`: add a link to an item (`spec`, `design`, `tech`, `knowledge`, `message`; a design link must point to a design document, a tech link to a tech document).

- `roadmap_propose`, `roadmap_accept_proposal`, `roadmap_reject_proposal` (2026-11-01): in a room only its lead calls the
  write tools above; everyone else proposes one of those calls and the lead (or the owner) accepts or rejects it
  (docs/ARCHITECTURE.md §6.8b).

Each call requires a one-line `reason` and records the message it came from. The wrap-up synthesis ends by bringing the roadmap in line with what was concluded.

### 2.5 Orchestrator interface (future)
- **Reads:** Ready items, with their acceptance criteria, dependencies and linked spec sections at the referenced version.
- **Writes:**
  - status changes (In progress, In review, Done), each with evidence;
  - `ticket`, `pr` and `commit` links: a `ticket` link when a ticket starts, a `commit` link (the merge commit) when it merges; the evidence stays in the events too;
  - the `blocked` marker and the backward move to Ready that comes with it (§2.2a);
  - new **steps** under a feature (implementation sub-tasks), marked created by the orchestrator.
- **Never** edits titles, acceptance criteria or structure above step level; it asks the owner instead.
- **Dependencies are honoured:** a ticket is cut only from a Ready leaf whose dependencies are all Done (or removed from
  the roadmap; a Dropped dependency still blocks until the owner removes it). `ticket_create` refuses otherwise, naming
  each unfinished dependency, and the CTO's brief and `roadmap_get` list the Ready steps that wait
  (`roadmap.ts unfinishedDependencies`, the same rule as Plan's "Blocked by" and Next up).

### 2.6 Display rules (fixed, no guessing)
- **Next up:**
  1. leaf items In progress, in roadmap order;
  2. then In review;
  3. then the first Ready leaf items whose dependencies are Done;
  4. then Designed ones (waiting for the owner's Ready);
  5. then the first Specified ones.
  Shows at most 5.
- **Done** items show ✓ and are struck through. **Dropped** items are struck through, muted, and marked "Dropped".
- **Progress:** each parent shows "x of y done", counting Done leaves out of all leaves that aren't Dropped.
- **Recent changes:** items changed since the owner last viewed the roadmap are highlighted. Each agent message that changed the roadmap gets a chip ("Roadmap: added 2 features to Phase 2") that opens those changes.
- **Briefing:** every discussion's briefing includes the roadmap outline (phases and features with their statuses, plus Next up).
- **Stages (per item, fixed table `stageOf`):** Planned → **Define**; Specified with a UI → **Design**; Specified without a UI or Designed → **Plan**; Ready, In progress, In review → **Build**; Done; Dropped. Parents use their derived status and their own `hasUi`. The roadmap shows each leaf's stage as a tag and filters by stage.
- **Stage summary:** `GET /projects/:id/stages` returns explicit counts for the stage status lines:
  `define { documents {approved, changed, never} (kind spec), discussions {active, ended} (the Product room's chapters with messages), items (planned) }`,
  `design { needsDesign (UI items specified), designed, documents {approved, changed, never} (kind design) }`,
  `plan { byStatus {…every status}, ready, readyWaitingOnDependencies, needsTechDesign (flagged steps not Ready yet), documents {approved, changed, never} (kind tech) }`,
  `build { tickets {phase: count}, mergesAwaitingOwner, runningAgents, workMode }`.
  A document counts as `approved` when its head is the approved version, `changed` when an older version is approved, `never` otherwise.

## 3. The CTO agent

### 3.1 What it is
The CTO is **not a new harness**. It is a configuration running on the owner's Claude Code CLI: a role prompt, a restricted tool surface provided by the app (§3.3), durable memory in SQLite, and an event-driven wake policy. Writing our own harness would mean calling the Messages API directly with an API key, giving up Max-plan usage for no gain.

The closest prior art:
- **Anthropic's own "Projects" (beta):** a coordinator that "sees what threads report back, not every step", plus project memory and an overview grouped by state.
- **Paperclip** (MIT): an org chart of agents, event-driven heartbeats, approvals bound to revisions, budget hard-stops.
- **Cursor Projects:** a coordinator that "doesn't write code itself; it plans the work, delegates".
- **Devin managing Devins:** push-not-poll, per-child spend.

### 3.2 Persistence: durable state, bounded sessions
- **One CTO session per project:** it runs while there's work and resumes by session ID.
- **When it starts fresh:** only on explicit triggers. The owner presses "Reset CTO", a milestone closes, or the session reaches the number of context compactions the owner set. It never starts fresh because it was judged "stale".
- **A fresh session's opening brief** is rendered from the database by code, never summarised by a model:
  - project charter and spec links (plus design and technical design links, the project's documents with their approved
    versions (§3.7f), and the steps flagged `needsTechDesign` that are not Ready yet — the Engineering room's work; the
    roadmap marks them "needs technical design");
  - the roadmap with ticket states;
  - active agents;
  - open questions to the owner;
  - the decision log (latest entries plus pinned ones);
  - the CTO's notes;
  - its last status posts.
- **Its memory lives in tables the owner can inspect:**
  - `decisions`: text, rationale, who decided (owner or CTO), and what superseded it.
  - `cto_notes`: keyed, with a size cap, edited through tools, auditable, and optionally approved by the owner.
  - `questions`: to the owner, with options, which tickets they block, and the answer.
  - `status_posts`: each tied to the event that triggered it.
- **Recall works the same way as in discussions:** search plus original records, never compressed summaries presented as fact.

### 3.3 Tools: enforced, not prompted
- **The repository:** read-only (`Read`, `Grep`, `Glob`), plus `git log/diff/show/status`. There is **no Edit or Write**, so "rarely codes" is enforced by its tools.
- **Read tools:**
  - `roadmap.get`, `tickets.list/get`, `runs.list/get`;
  - `run.transcript_tail`;
  - `git.branch_status`, `ci.status`, `pr.get`;
  - `usage.get`, which returns the provider-reported limits from the usage dashboard;
  - `documents_list` and `document_read({document_id, section?})`: the project's documents at their **approved**
    versions, never drafts (§3.7f).
- **Act tools:**
  - `ticket.update`: follows the status rules in §2.2.
  - `worker.spawn({ticket, harness, model, effort, instructions, budget})`: returns a run, or a typed refusal (`concurrency_full`, `budget_exhausted`, `rate_limited`, `ticket_locked`).
  - `worker.message` and `worker.stop`. A ticket's worker takes messages only while its ticket is **working** (§3.7g).
  - `ticket_rework({ticket_id, findings})` (2026-11-01, §3.7g): changes to an output that awaits merge; its candidate is withdrawn and the findings are the worker's next output.
  - `review.request` with a reviewer harness, model and effort.
  - `status.post`, `question.ask`, `decision.record`, `notes.write`.
  - `design_change_request` (§3.7c): the only way to change an approved design linked to a ticket; it asks the owner.
  - `propose_run_config` (2026-11-01): proposes how the owner runs the product; it becomes one of its questions to the owner and applies only if the owner chooses "Use this run configuration" (docs/ARCHITECTURE.md §9a).
  - `spec_issue_raise({item_id, target, document_id, section?, text})`: takes a problem in a linked document back to the room that owns it and to the owner; the item is blocked until the owner answers (§2.2a).
- **Activity labels:** every CTO tool has a `describe()` (like the room tools, `server/core/toolLabel.ts`): a label built
  from the call's own arguments and the records they name (ticket → title, run → agent name, item → title). The agent
  events API (`GET /agents/:id/events`) attaches them to the CTO's `tool_use` blocks (`labels[<tool_use id>]`; Claude
  Code's Read/Grep/Glob from their fixed table); the transcript shows the label instead of the raw name and JSON.
- **`merge_ticket`, for eligible changes only** (O4). The app does the merge: it re-checks eligibility against the current base branch, merges in its own clone and refuses otherwise. There is no push and no file-writing tool.

### 3.4 When it wakes: decisions only, batched
Every CTO turn re-reads its whole context (instructions, tools, brief, conversation), so each wake costs tens of thousands
of cached tokens however small the turn. The CTO is therefore woken only for events that need its decision. One explicit
table classifies every event kind (`server/orchestrator/cto/wake.ts`, `WAKE_POLICY`); nothing is inferred from names or text.

| Rule | Event kinds | What happens |
|---|---|---|
| **immediate** | `owner_message`, `discussion_mention` | The owner is waiting: a turn starts now and takes everything queued with it. |
| **batched** | `question_answered`, `schedule`, `worker_failed`, `worker_waiting`, `attempt_failed`, `ticket_escalated`, `ticket_paused`, `review_verdict`, `review_failed`, `merged`, `merge_refused`, `merge_rejected`, `merge_reverted`, `merge_readiness` when `eligible: true` (the CTO may merge), `qa_ready`, `qa_failed` (S4), `spec_gap_reported`, `block_resolved` (§2.2a), `worker_finished` when `procedureHandles: false`, `conflict_rework_limit` (§3.7g) | A turn starts after a fixed **10-second** window (`WAKE_BATCH_MS`); everything that arrives meanwhile goes into the same turn. |
| **queued** | `worker_finished` when `procedureHandles` is true, `ci_completed`, `merge_readiness` when not eligible (it waits for the owner), `qa_tests_protected` and `writer_done` (S4), `conflict_rework` (§3.7g) | Never starts a turn: the app's procedure acts on these itself (commit, checks, reviews, rebase). They are delivered, in order, with the next wake. |

- **`worker_finished` carries `procedureHandles`** (2026-11-01), set by the app when the event is queued
  (`TicketController.procedureHandlesTurn`): true when the agent is the current attempt's worker and its ticket is
  working, checking or reviewing (that turn is, or is becoming, the output), or a running QA engineer; false for any
  other finished turn, which the procedure records nowhere. False wakes the CTO, and the wake message says the turn was
  not recorded and in which phase the ticket is.
  - **Why (demo 2026-11-01):** the CTO messaged the writer of a docs ticket that already awaited merge. The writer's two
    finished turns produced only `worker_finished` events, which were all `queued`, and nothing else followed, so the CTO
    sat idle with `pendingEvents: 2` for 10 minutes. A storage-notices worker ending with `error_during_execution` while
    its ticket awaited merge was queued the same way. Such messages are now refused (§3.7g); the field is the safety net
    for any other turn nobody records.

- **Exactly once:** a turn claims every pending event (all three rules) in one transaction; events arriving mid-turn wait and go out together when the turn ends.
- **No polling loops.** Nothing "checks in" in the background, which matters for usage limits.
- **No empty updates:** the CTO's instructions say to post a status update only when something changed that the owner should know, never "nothing changed"; when the events need no action it ends the turn with a one-line reply and no tools.
- **Why (measured, Recipe Planner demo, 2026-10-31):** before this policy, one merge led to 4 CTO turns in 22 s (14 model calls, 239k tokens, of which 211k cache reads and 3.3k output), because each of *merged*, *worker finished*, *checks passed* and *review verdict* arrived just after the previous turn ended.
- **Token display:** the org chart shows output and cached tokens separately (`3.3k out · 211k cached`); the tooltip and the transcript details list all four reported numbers (output, cache read, cache write, input).

### 3.5 How the owner talks to it
- **CTO chat:** a dedicated chat in each project's Work mode.
- **In discussions:** `@CTO` in any discussion ("is X built?", "would this conflict with in-flight work?").
- **Questions:** the CTO's questions appear in the Review / "Needs you" inbox with options, so they're never buried in chat.

### 3.6 Budgets and concurrency (all explicit, all enforced by the app)
- **Concurrency:** no cap (owner decision, §6). The CTO decides how much to parallelise.
- **Per worker:**
  - limits on how deep and how many sub-agents it may spawn;
  - `--max-turns`;
  - a token cap (`worker_spawn` `token_cap`) enforced from reported usage, which stops the worker if breached. It is stored
    with the attempt (`ticket_attempts.token_cap`, migration 25), so it survives restarts and covers every worker process of
    that attempt (a restarted worker counts the attempt's earlier processes too).
- **Plan gating:**
  - **What stops new work:** Claude reporting a warning or rejected status, or any reported limit at or above the owner's
    **stop-at percentage** (below). Claude's or Codex's own `severity` field is used directly, with no projections.
  - **`credits_required`:** pauses work and asks the owner.
- **Owner budgets (built, `server/usage/budgets.ts`; API `server/http/api-budgets.ts`; migration 25).** All explicit
  settings, explicit sums of recorded usage, fixed rules:

  | Setting | Scope | Default | Meaning |
  |---|---|---|---|
  | `daily.outputTokens` | per project | none | output tokens reported by the providers for this project's Work (CTO, workers, reviewers, specialists) today |
  | `daily.costUsd` | per project | none | US dollars **reported by OpenRouter** for this project's Work today |
  | `total.outputTokens`, `total.costUsd` | per project | none | the same, summed since `total.since` |
  | `daily.outputTokens`, `daily.costUsd` | global (all projects) | none | the same sums over every project today |
  | `workStopAtPercent` | global | 100 | no new Work starts while any Claude or ChatGPT plan window is at or above this percentage |
  | `discussionStopAtPercent` | global | off (null) | the same rule for discussion replies |

  - **Units.** *Output tokens* = the sum of `work_usage.output`, exactly as each provider reported it (Claude Code's
    `modelUsage`/`usage`, Codex's thread totals, OpenRouter's usage). Rows whose provider reported no output count as
    nothing and are listed as "not reported". *Dollars* = the sum of `work_usage.cost_usd`, which **only OpenRouter
    reports** (its reviewer turns). Claude and ChatGPT plans report tokens and plan-window percentages, never dollars, so
    their usage never counts towards a dollar budget, and dollars are **never estimated from tokens**. Discussion usage is
    not counted (budgets are for Work); discussions use the stop-at percentage instead.
  - **Periods (fixed).** `daily` = the current calendar day in the computer's local time, 00:00 to the next 00:00.
    `total` = from the moment a total limit is first set (`since`); changing the limit keeps `since`; only the owner's
    explicit `total.reset` restarts it; clearing both total limits clears it.
  - **The rule.** A limit is reached when spent ≥ limit. Checked, in a fixed order (project daily, project total, global
    daily; tokens before dollars), **before every Work start**: a CTO turn (a new process *or* a message to the live one),
    `worker_spawn`, a restarted worker or a message that starts a worker's next turn (review findings, resume), every
    reviewer (Claude, Codex and OpenRouter) and every specialist (QA, technical writer). The supervisor refuses any process
    start with `budget_exhausted` as well, so nothing slips through.
  - **What a refusal does.** `worker_spawn` returns `budget_exhausted`; a ticket whose next step was refused is paused with
    the reason `budget_exhausted` and what to redo (`resume_worker` / `request_reviews`); the CTO's pending events wait and
    its state shows `blocked.reason = 'budget_exhausted'`. The first refusal records **one** open pause per project
    (`budget_pauses`), which is the Inbox item "Work paused in <project>: daily budget reached" (kind `budget`) and a
    `budget.updated` bus event (the hook for notifications).
  - **Running agents finish their current turn.** Nothing running is stopped by a budget; only new turns are refused. A
    turn in progress can therefore take the spend past the limit by what that turn uses.
  - **Resume (fixed rule, explicit events only).** When the owner changes a budget, and at local midnight (one timer for
    the next midnight; nothing polls), every open pause whose project the budget now allows is cleared
    (`cleared_by = budget_changed | period_rollover`), tickets paused with `budget_exhausted` resume, and the CTO's waiting
    events are delivered. The owner can also resume a ticket by hand; it pauses again if the budget still refuses.
  - **Stop-at percentage.** Replaces the hard-coded 100%: a window reported at or above it refuses new Work starts with
    the gate code `plan_threshold` (100% stays `rate_limited`); tickets pause with `usage_limit` and resume on the next
    usage update or budget change that allows starts.
  - **Discussions.** Every reply on a plan (Claude, ChatGPT) goes through the plan gate before launch, but is refused
    only at a hard limit: a reported window at 100% or more, Claude's `rejected` status, ChatGPT's `limitReached` or
    ordinary usage not allowed, extra-usage credits in use — plus `discussionStopAtPercent` when the owner set it.
    Early warnings (Claude's `allowed_warning` status, a window severity other than normal) do **not** refuse a reply;
    they still stop new Work starts. A
    refused reply fails with the existing `usage_limit` error (nothing is sent) and closes the automatic chain like a
    provider-reported limit. OpenRouter replies are not plan-gated (its key limit is enforced by the adapter).
  - **API.** `GET /budgets` (global settings, all projects' spend today, each project's view), `PATCH /budgets`
    (`daily`, `workStopAtPercent`, `discussionStopAtPercent`), `GET /budgets/log`; `GET /projects/:id/budget` (settings,
    spend for `daily` / `total` / `globalDaily`, the current check, the open pause), `PATCH /projects/:id/budget`
    (`daily`, `total` with optional `reset: true`; `null` clears a limit), `GET /projects/:id/budget/log` (changes with
    before/after, and the pause history). Every change is validated and logged with before/after.

### 3.7 Review and merge gates
1. The worker finishes with a structured report: changed files, tests run, known gaps.
2. The app checks that the worktree is committed and rebases cleanly.
3. A reviewer checks the work in a fresh, read-only session and returns a structured verdict. Which models review is the owner's choice; a reviewer from another provider (e.g. GPT reviewing Claude) is the recommended practice, not a rule.
4. CI passes.
5. Merge, under the owner's merge policy (§6, item 5). An owner approval is bound to the commit SHA. Requested changes go back to the same worker, within the attempt procedure (§6, item 6).

### 3.7a Extra reviewers by explicit rule (S3, 2026-10-31)
The owner selects the reviewers every output needs (§6.4). A **review rule** adds one more required reviewer when an
explicit condition on the ticket holds; nothing is inferred (`server/orchestrator/reviewRules.ts`, `REVIEW_RULES`).

| Rule | Condition (one recorded field) | Reviewer | Contract |
|---|---|---|---|
| `designer-ui` | the ticket's roadmap item has `hasUi === true` (never on docs tickets) | the UI/UX designer: Claude Code, the project's designer model/effort (Build settings › Reviews and merging; Settings › Defaults › Work), read-only like every reviewer | `review_submit` with the same verdict shape, and every finding names a design `area` (flow, layout, states, interaction, accessibility, responsive, copy, visual) |
| `security-paths` (S4) | the security reviewer is on, and the output changes a path matching `specialists.security.securityGlobs`, or the CTO set `security_requested` on the ticket (`security_review_request`) | the security reviewer: the owner's choice, else the selected GPT reviewer's model, else Claude (the designer's model); read-only, with the checklist `skills/security-review/SKILL.md` and the matched paths | `review_submit` where every finding has a `category` (secrets, injection, auth, validation, dependency, network, data_exposure, config, other) and a security `severity` (low, medium, high, critical); any high/critical finding sets `flag_for_owner` (explicit rule), so the change never becomes eligible for a CTO merge |

- A rule reviewer runs in every review round of the ticket, next to the owner's reviewers, and must approve like them.
  Its review row records `role = 'designer'` (`ticket_reviews.role`, migration 15); merge readiness counts it under that
  role (`Reviewer designer has not reviewed this change.`), the org chart and merge card label it "Designer".
- The designer reviews against the **approved design**: each `design` link on the item → the document's latest approval
  set (of the version recorded on the link, when it names one): that document version (the linked section when given)
  and the screen versions approved with it, including screens approved later without a new document version — rendered
  as untrusted data in its prompt (`renderDesignContext`). An item without a design link says so, and
  the designer is asked to flag it for the owner.
- S4 adds the security reviewer through the same mechanism (`ticket_reviews.role = 'security'`, labelled "Security").
  Rule conditions read the item, the ticket's explicit flags and the output's changed paths (`git diff --name-only`
  between the attempt's base and the output commit).

### 3.7b Specialists (S4, 2026-10-31)
The owner asked for specialists only if they are "actually specialised to the specified tasks and aren't just different
titles for the same model". Each is therefore defined by what the app **enforces**, not by its prompt
(`server/orchestrator/specialists/`, settings `specialists` in the project's orchestrator settings; defaults: QA on,
security on, writer off).

| Role | Trigger (explicit) | Scope (enforced) | Input | Output contract |
|---|---|---|---|---|
| QA / test engineer | a new step ticket (`Tickets.createListeners`), or the CTO's `qa_request`; before any worker | Edit/Write permission rules only for `testGlobs`; the app rejects the run if anything outside them changed; may run exactly the check commands (OS sandbox) | the step's numbered acceptance criteria, its linked approved spec section(s), the approved design if `hasUi` | `qa_report` {tests[{file,name,criterion}], criteriaCovered, notCovered[{index,reason}], alreadySatisfied[{index,reason}]}: every criterion covered or explained; reported files must exist. **Red check**: the check commands must pass on the base alone, and fail on base + QA tests, unless every covered criterion is reported already satisfied (`satisfied`) |
| Security reviewer | the `security-paths` review rule (§3.7a) | read-only reviewer | diff, matched security paths, the checklist skill | typed security findings; high/critical → owner |
| Technical writer | merges of step tickets (`merged` ticket event), batched over `WRITER_BATCH_MS` (10 s) into one run; docs merges never retrigger it | Edit/Write only for `docsGlobs`; no commands; the app fails the attempt if anything outside the docs paths changed | each merge's diff, ticket title, acceptance criteria, spec section | `docs_report` {files[{path,summary}], citesCommits}: must cite at least one of the merges given; an output without a valid report is sent back (at most 3 times) |

- **QA flow:** the run's own worktree `al/<ticket>-qa-<n>` from the base tip; the app commits the tests and runs the red
  check; on `red`/`satisfied` the CTO is woken (`qa_ready`, batched) and `worker_spawn` starts the worker **from the QA
  commit**. While QA runs, `worker_spawn` refuses `qa_pending`; after `qa_failed` it refuses `qa_failed` unless the CTO
  passes `without_qa_reason` (recorded as a `skipped` run). With QA off, workers start as before.
- **Protected tests:** before an output is committed, the app compares the QA test files in the worker's worktree with
  the QA commit (`git diff --name-only <qa> -- <files>`); changed files are restored, the worker is told, and the turn is
  not an output (`qa_tests_protected`, queued for the CTO). After 3 such turns the attempt fails. The CTO can allow
  specific files with `qa_test_change_approve` (audited in `qa_test_changes` with its reason).
- **What a docs ticket copies** (`DOCS_TICKET_FIELDS`, `Tickets.createDocs`; demo 2026-11-01: a docs ticket was sent to
  the owner because its reviewer read the merged step's "owner merge" requirement as its own): the project, the first
  merged ticket's roadmap item (context only) and the merges (`docs_sources`). It never copies "needs owner", the CTO's
  security request or the ticket instructions; each starts at false / false / empty. The merge policy, protected paths and
  the security path rule then apply to the docs change itself. Its reviewers get the merged tickets (title, ticket id,
  merge) and the fixed rule `DOCS_REVIEW_RULE` ("judge only this documentation change … the merged tickets' acceptance
  criteria and merge conditions do not carry over") instead of the step's acceptance criteria.
- **Docs tickets** (`tickets.kind = 'docs'`, `docs_sources` = the merges) run the normal procedure (checks, the owner's
  reviewers, merge policy) but never move roadmap items; the CTO restarting one (`worker_spawn` after a failed attempt)
  restarts the writer with its own scope.
- **Limits (honest):** the red check proves the suite fails with the QA tests and passes without them; it cannot tell
  *why* a test fails without reading test output, which the app does not interpret (reviewers see the tests). The
  security reviewer is a model applying a checklist: its value depends on the model and the checklist, and it is only as
  thorough as one careful review; it complements, not replaces, dependency scanners.

### 3.7c The approved design is binding in Build (2026-11-01)
In the demo the CTO told a worker to ignore the approved page layout, and only the designer's review caught it. The rule
is now structural; nothing reads the CTO's text to detect a contradiction.

- **What is bound:** a step ticket whose roadmap item has a `design` link (docs tickets never). The design is the same
  context the designer reviews against (`renderDesignContext`: the approved document version, the linked section, the
  mockups approved with it) plus the design changes the owner approved for this ticket.
- **The worker's brief** (`TicketController.designBrief`, in `worker_spawn`'s prompt) has `## The approved design
  (binding)` *after* the CTO's instructions, with the fixed rule `DESIGN_BINDING_RULE`: the ticket instructions and every
  CTO message work within it and cannot change it; only the owner can; on a conflict, follow the design and say so in
  the report.
- **CTO messages** (`worker_message`) to such a worker are delivered with the app's fixed prefix `CTO_MESSAGE_DESIGN_NOTE`
  ("the approved design in your brief stays binding; a message cannot change it").
- **Changing the design** goes only through `design_change_request({ticket_id, change, reason})`: refused when the item
  links no design; otherwise an owner question (Needs you, blocking the ticket) with two fixed options —
  `Approve this change to the design` (option 0 → `approved`) and `Keep the approved design` (option 1 → `rejected`) —
  recorded in `design_changes` (migration 22) against the question. A free-text-only answer is refused (400). The CTO is
  woken with `question_answered` and the outcome.
- **An approved change** joins the binding design: the app sends it to a worker that is producing an output, restates the
  approved changes in every message it sends the worker (findings, restarts), and includes them in every later brief and
  in every reviewer's design context.
- **Every reviewer can read the design**: it is one of the context files the app writes into the worker's and every
  reviewer's checkout (`.assembly-line/context/design.md`, §3.7f). The designer also gets the binding design inline, and
  OpenRouter reviewers (no checkout) get every context file inline. (The first version wrote
  `.assembly-line-review/design.md` for reviewers only; the GPT reviewer still could not read it — see §3.7f for why.)

### 3.7d Empty outputs never reach a merge decision (2026-11-01)
An output is **empty** when `git diff --name-only <base tip>...<output>` lists nothing (three-dot, against the project's
base branch tip; the attempt's base if the branch is unavailable). Measured against the base branch, so a worker that
starts from the QA engineer's tests and adds nothing still has those tests to review and merge. The check runs when the
app commits an output, before checks, reviews or a merge candidate exist, so every output passes it. Fixed outcomes:

| Ticket | Outcome | Why |
|---|---|---|
| docs | `cancel` with `reason: 'no_changes'` (phase `cancelled`, the event in the ticket log); the CTO gets `writer_done` with `noChanges`; the worktree is removed | the writer found nothing to change; there is nothing to merge |
| step | `worker_failed` with `NO_CHANGES_REASON` → the attempt fails: the CTO's revision (attempt 1) or the owner's escalation (attempt 2) | a step's worker must change something; the CTO decides what next |

No new phase was added (the interface already shows `cancelled`); a separate "closed, no changes" phase would be an
interface change (owner decision).

### 3.7e Reviewers and the project's checks (2026-11-01)
Reviewers stay read-only (Claude Code: Read/Grep/Glob only; Codex: `read-only` sandbox) and can never change or push the
branch. In the demo the GPT reviewer tried to run the build in its checkout and got EPERM. Reviewers no longer need to:
the app already runs the project's check commands on every output, in the worker's worktree at exactly the output's
commit, under the OS sandbox (O3), before any review. Every reviewer's prompt now has `## The project's checks on this
commit (run by the app)` with the overall status and each command's exit code and output tail (untrusted), from the
recorded `ticket_checks` row for that commit; every reviewer system prompt has the fixed line `REVIEWER_CHECKS_LINE`
("do not try to build, test or change files … judge from those results"). Nothing extra runs: the results are the same
ones merge readiness uses. (It first said "you cannot run commands", which kept Codex reviewers off their only
file-reading tool; §3.7f.)

### 3.7f Build agents read the approved documents (2026-11-01)
In the second Recipe Planner demo nobody in Build could read the spec or the technical design: workers had the roadmap
summary, acceptance criteria and the CTO's instructions; reviewers had the design for UI items only; the CTO had no
document tool. Every code ticket was flagged for the owner and the owner pasted ~27k characters into answers by hand.
Now the documents reach Build by fixed rules (`server/orchestrator/documents.ts`, `BuildDocuments`); nothing reads model
text.

- **Which documents.** A step ticket's roadmap item → its `spec`, `design` and `tech` links (docs tickets: none). Each
  link resolves to an **approved** version by one rule (`resolveLink`): the version the link names, if that version is
  approved; otherwise the document's approved version (with a note that the named one is not approved); no approved
  version → nothing (a note says so). **Drafts are never given to Build.** A newer version is named ("a newer draft
  (version N) exists; it is not approved and does not apply"). The linked section is found by its heading path
  (`findSection`); a section not in that version is noted and the full document is the reference.
- **Context files.** The app writes one read-only (0444) file per link type that has an approved document into the
  **worker's worktree** (at `worker_spawn`, and again when a restarted worker's worktree was restored) and **every
  reviewer's checkout** (owner-selected, designer, security): `.assembly-line/context/spec.md`, `design.md`, `tech.md`
  (`CONTEXT_FILES`). Each file: a header naming the ticket, the roadmap item and every linked document (title, document id,
  approved version, section, newer versions); then each linked section; then each approved document in full, once, for
  reference. `design.md` adds the mockups approved with that version (`setForVersion`, full HTML) and the design changes
  the owner approved for the ticket (§3.7c). Nothing is written when the directory already exists (the app wrote it
  earlier, or the commit tracks that path — then reviewers get the documents inline).
- **Never committed.** `.assembly-line/context/` is reserved for the app: `Worktrees.commitOutput` adds with
  `:(exclude).assembly-line/context`, and the changed-path lists (`changedSince`, `changedPaths`) leave it out. Claude
  workers also have `Edit/Write(./.assembly-line/context/**)` in their denied rules.
- **Briefs and prompts list them.** The worker's brief has `## The approved documents for this item` right after the
  roadmap item (before the CTO's instructions): each link with document id, approved version, section and its file path
  (`CONTEXT_FILES_NOTE`: read them before you start). The worker system prompt says the same. Every reviewer's prompt has
  the same section with the paths in its checkout; OpenRouter reviewers (no checkout) get the files' contents inline.
- **Every reviewer harness can read them.** Each reviewer system prompt ends with `## How you work in this session`:
  the harness's read line and submit line (`REVIEWER_READ_LINE`, `REVIEWER_SUBMIT_LINE`, `reviewerSystemPrompt`).
  - *Why the GPT reviewer could not read the design (problem 3), found from the demo's Codex transcripts and confirmed
    with live Codex 0.165 turns:* the file was there and readable (Codex's read-only sandbox reads the checkout, dot
    directories included). But Codex's only file tool is its shell (`exec_command`), and every reviewer system prompt
    said "You cannot run commands". Across 58 GPT reviews Codex never ran a command: it read files through the owner's own
    `node_repl` MCP server (`js`, 56 calls) or gave up after `list_mcp_resources` — as in "Render the 7×3 planner grid"
    ("design.md … was not accessible through the available file-reading tools"). With the old prompt a live turn read the
    file through `node_repl`; with the new lines it read all three context files with `cat` in its sandbox.
  - Codex: "Read files with your shell command tool. It runs in a read-only sandbox …; the context files … are inside a
    dot-directory: use ls -a or rg --hidden". Claude Code: Read/Grep/Glob, open the files by path. OpenRouter: no file
    tools; everything is in the message.
- **Every reviewer role submits the same way (problem 7).** The owner-selected reviewer, the designer and the security
  reviewer each have their role's `review_submit` (Claude Code: over MCP, `mcp__app__review_submit` in `--allowedTools`;
  OpenRouter: inline tool); Codex submits the role's schema-constrained final message. The security reviewer in the demo
  ran on Codex, whose system prompt told it to call a `review_submit` tool it does not have ("The review_submit tool was
  unavailable"). Role prompts now name no mechanism; the harness's submit line does ("that structured message is your
  review_submit (there is no separate tool to call)"). The org chart labels it "Security review".
- **When to flag for the owner (problem 11).** Every reviewer system prompt has `FLAG_FOR_OWNER_RULE`: flag only for a
  protected path or security-sensitive behaviour, a conflict with an approved document that the acceptance criteria do
  not settle, a deviation from the approved design, or an approved document that is itself wrong; never for what the app
  already does (checks, merging against the current base and re-running the checks on the merge result, the documents)
  — a problem the worker can fix is a `request_changes` finding. The app still records whatever is flagged and never
  reads the reason.
- **The CTO.** Two read tools (with `describe()` labels): `documents_list` (every project document: id, kind, approved
  version, newer draft) and `document_read({document_id, section?})` (the approved version or one section of it, never a
  draft; says when a newer draft exists; refuses other projects' documents; an unknown section lists the sections).
  `ticket_get` lists the ticket's linked documents (ids, approved versions, sections); the opening brief adds the design
  links and the project's documents with their approved versions.
- **Not covered.** QA engineers keep their inline linked spec section (§3.7b) and get no files; docs tickets get none.
  (Codex agents no longer load the owner's `~/.codex` MCP servers and plugins, e.g. `node_repl` or computer use: since
  2026-11-02 every Codex process runs on the app's own profile, `CODEX_HOME=<dataDir>/codex`, with no MCP servers,
  plugins or apps, and its own sign-in — docs/ARCHITECTURE.md §10. A Codex reviewer's only file tool is now its
  sandboxed shell, as the read line says.)

### 3.7g Parallel tickets, conflicts and changes after approval (2026-11-01)
Demo 2026-11-01: 9 merges were refused for conflicts in shared files (`src/lib/index.ts`, `web/app.js`); two attempts were
used up by conflict-only rework; the owner was twice asked to approve a change that could not merge; README edits asked of
a writer whose ticket awaited merge were lost and the CTO sat idle. Every rule below reads recorded fields or git; nothing
parses model text, and the app never guesses which files a ticket will touch.

- **Conflict rework does not count.** Whenever git finds that an output conflicts with the base branch tip
  (`git merge-tree --write-tree --name-only`, `Worktrees.conflictsWith`, or the merge itself), the ticket gets
  `base_update` with `reason: 'conflict'`: the new base is merged into the worker's worktree (conflict markers left in the
  files) and the worker resolves them as the next output. That output is recorded with `ticket_outputs.reason =
  'conflict'` (migration 28) and is not counted toward the 3 outputs (`TicketState.conflictReworks`; `countedOutputs =
  output − conflictReworks`). The worker's message says so. **Cap:** `MAX_CONFLICT_REWORKS = 3` in a row
  (`conflictStreak`, reset by any other rework and by a new attempt) are free; the next conflict counts like any rework
  and the CTO gets `conflict_rework_limit` (batched) to serialise the colliding tickets. Checks failing on the merge
  result (`reason: 'checks'`) are real rework and count. The CTO gets `conflict_rework` (queued) for each one.
- **Where conflicts are found** (`ConflictWhen`): before an output's checks (so it is rebased before it is reviewed;
  `base_update` is allowed from `checking` for a conflict), before it is offered for a merge decision (merge readiness),
  after another merge or revert moved the base (every undecided candidate is checked again, `recheckCandidates`; those
  held by a block wait as they are), at the owner's approval, and when merging.
- **The owner is only offered changes that apply.** A change that does not apply cleanly to the current tip never becomes
  an `awaiting_owner` (or `ready_to_merge`) candidate, so it is not in the Inbox or the decision bar. Approving is checked
  again against the tip first (`MergeExecutor.ownerDecide`, now async): if it conflicts, nothing is queued or merged, the
  ticket goes back as a conflict rework, and the 409 says so plainly ("Not merged: this change no longer applies cleanly
  to main (now …), which moved after it was reviewed; it conflicts in … Nothing is waiting for you on this ticket now.").
  A base that moved by the owner's own sync is caught at approval and at merge, not before (the sync does not re-check
  candidates).
- **Changed files, exact.** Each output records the paths it changes (`ticket_outputs.changed_paths`, `git diff
  --name-only <tip>...<output>` when committed — the same diff that decides an empty output, §3.7d). The CTO's brief,
  `tickets_list` and `ticket_get` show each open ticket's latest changed files and the **shared files** (changed by more
  than one open ticket, with the tickets). Two fixed rules in the CTO's prompt: (1) do not start a ticket whose likely
  files — the CTO's judgement, not the app's — overlap an open ticket's changed files unless it is needed now; (2) when two
  open tickets change the same file, merge them one at a time and let the other be rebased before it is reviewed or
  offered (the app enforces the rebase when they conflict, above).
- **No work for a worker whose output is past it.** Fixed rule (chosen over recording late edits as a new output, which
  would silently replace an approved candidate): `worker_message` to a ticket attempt's worker is delivered only while
  that attempt is current and its ticket is **working**. In `checking`/`reviewing` it is refused (the findings come back
  by themselves); in `awaiting_merge` it is refused with the way forward: `ticket_rework({ticket_id, findings})`, which
  withdraws the candidate (`superseded`), sends the findings to the same worker as its next output (counted, like a
  review finding; the attempt fails after output 3) and checks and reviews it again. Other phases: "takes no more work".
  Agents that are not an attempt's worker (the QA engineer) are unaffected.
- **Every unrecorded turn wakes the CTO:** `worker_finished` with `procedureHandles: false` (§3.4).
- **Revert of a docs ticket:** a docs ticket has no step of its own, so a revert changes no roadmap item (it used to set the
  first merged step back to Ready); the owner's confirmation and the CTO's `merge_reverted` message say which by
  `tickets.kind`.

## 4. Org chart

### 4.1 Process model
- **One process per agent:** every agent the app starts (CTO, workers, reviewers) is its own `claude -p --input-format stream-json --output-format stream-json --include-hook-events --forward-subagent-text --session-id <uuid> -n <name> --model … --effort …`. GPT workers use `codex app-server`.
- **Sub-agents a worker spawns** show up as children through Claude Code's task events.
- **Why the CTO doesn't spawn workers as its own Claude sub-agents:** they would die with its process, share its permissions, be capped at 3 levels deep and 20 at once, and put agent lifecycles under the model's control instead of the app's.

### 4.2 Data: exact, from events (no estimates)
| Field | Source |
|---|---|
| Node created, parent | Claude Code `task_started` (`task_id`, `parent_task_id`, `spawn_depth`, `description`), and the Agent call's `model`/`effort`. Codex `collabToolCall` with `parentThreadId`. Nodes are keyed on `agent_id`/`task_id`, never `tool_use_id`. |
| Model actually used | The `model` reported on each of that agent's messages |
| Effort | The value requested, plus the effort the hook events report as in effect |
| What it's doing | The `description` from the agent call, plus the name of the last tool it used. Any model-written summary is labelled as such. |
| Running time | Start and end times from task events (the age stops counting when the agent finishes) |
| Tokens | Usage reported per sub-agent (total tokens, tool uses), or per message for top-level agents. The whole tree's total comes from `modelUsage`. Tokens, not dollars (on Max, dollar figures are estimates). |
| State | `queued → starting → running ⇄ waiting_input → completed / failed / stopped / interrupted`, from the task and session-state events. The full live set is rebuilt from `background_tasks_changed`. Every transition records the event that caused it. |
| Local / cloud | Known exactly: the app launched the agent. Cloud sessions (`claude --cloud`) have **no documented status or token API**, so a cloud node shows only what's known (created, link, last message sent) and its state as "unknown", never guessed. |
| Transcript | The app's own copy of the event stream (`agent_events`). Claude's `.jsonl` files are only a fallback. |

### 4.3 UI
Build › Agents (formerly Team) has two views of the same explicit fields, toggled **Table | Chart** (remembered per
project); the rules live in `web/src/teamModel.ts` (pure, tested). One ticket's details live only in Build › Tickets
(docs/DESIGN.md → Build); the CTO only in Build › CTO. The side pane below is now the Agents workspace's right column and
holds an agent's transcript; ticket and CTO boxes open those views.
- **Table:** one line per agent on fixed columns (Agent 22 · Task · Model 18 · Effort 7 · State 15 · Time 8 · Out 6 ·
  Cached 7 ch; Effort then Model move into the row tooltip below ~124/110 ch), grouped:
  - **Waiting for you** — the ticket's latest merge is `awaiting_owner`, it is `escalated`, it is paused
    `waiting_for_owner`, or one of its agents is `waiting_input`;
  - **In progress** — every other open phase; **Done** — `merged`, `cancelled`; **Other agents** — no ticket.
  Ticket rows span the columns (title · attempt/output · checks and each reviewer's verdict · phase · action). Workers
  come first, then reviewers newest output first; sub-agents nest under their parent; earlier attempts fold into one row.
  Default folding: Done tickets, earlier attempts, and a finished agent's sub-agents; anything live or waiting for the
  owner never folds; manual folds are remembered.
- **Chart (v2, role lanes):** the CTO centred over the span of the ticket columns,
  one column per ticket (waiting for you first, then in progress; **Active | All** adds Done, muted, last), joined to
  the CTO by a bus line. Below, one **lane per role** in a fixed order — QA · Worker · GPT / Claude / OpenRouter review ·
  Design review · Security review · Writer — with the current attempt's latest agent of that role in each column, or an
  aligned blank slot; a lane appears only when a visible column uses it. There is no label margin: every box names its
  role (icon + "Worker", "Reviewer", "Designer", "Security", "QA", "Writer"), and each row is a named group for assistive
  tech. Every box is one size (`ChartBox`, 30ch × 3 single lines; full text in the tooltip). Sub-agents are a `⑂n`
  badge on their worker (explicit `subagentCount`); earlier attempts a `↻n` badge on the ticket. Layout:
  `teamModel.chartLanes`; keys: ↑/↓ rows (skipping empty slots), ←/→ columns, Enter into the side pane.
  - **Effort shown:** the set or observed effort; for an agent started without one, the model's default exactly as its
    harness reports it — Codex app-server `model/list` (`defaultReasoningEffort`, read on startup and when the ChatGPT
    account changes; no turn) — shown as "low (default)". Claude Code's `initialize` reports supported levels but no
    default, so a Claude agent without an effort shows "the model's default (not reported)". Settings selects name the
    empty option the same way ("Default (low)" / "Default (not reported)") and offer only reported values.
  - **Box lines** (fixed per kind): CTO — state · model·effort · "wakes on events · n queued"; ticket — title ·
    pipeline (work › checks › review › merge) + phase · the one action (Review merge / Answer / Reply) and verdict
    badges, or attempt/output + badges; worker — role + state · model·effort · time · ▸ tool · ⑂n; reviewer — role +
    state · model·effort · verdict and findings; QA — red check and criteria covered; writer — docs output.
  - **Emphasis** (`teamModel.agentTone` / `ticketTone`): needs you and failures loud (amber / red border and tint),
    running medium (accent border; Claude's star), done/stopped/asleep quiet (dashed, muted). State is always glyph +
    word, never colour alone; kind icons from the shared Icon set.
- **Side pane** (`SidePane` + `useSidePane`): clicking a box opens its details beside the chart or table — a **ticket**
  (pipeline, roadmap item with spec/design links, the main action with the merge's reasons or the blocking question,
  acceptance criteria with the QA test covering each, every attempt › output with commit, checks and each review's
  verdict and findings, the merge card, branches and the CTO's instructions), an **agent** (transcript, reply box) or
  the **CTO** (chat, questions, decisions, notes; earlier processes in a picker). (Redesign: ticket and CTO details moved
  to Build › Tickets and Build › CTO; deep links are `/build/tickets/t/<ticket>`, `/build/agents/a/<agent>`, `/build/cto`,
  and the old `/build/team/…` links redirect.) With the pane open, arrow keys move the selection and the pane follows (URL replaced, not
  pushed); Enter moves focus into the pane, Esc returns to the box, Esc again closes; ⌥Enter toggles full width.
- **Done vs Stopped:** "Done" when the agent completed, or the app stopped its idle process after a successful turn
  (`stoppedBy: 'app'` and `meta.lastResult` a success — recorded from Claude's `result` and from Codex's
  `turn/completed`; for nodes recorded before Codex results were kept, a recorded review verdict). "Stopped by you/CTO"
  only when the owner or the CTO stopped it. The CTO between wakes is **Asleep** (its session exists, the app closed
  the idle process, Work mode on, not blocked); "Stopped" only when the owner stopped it.
- **Facts added to nodes and tickets** (`server/orchestrator/nodeView.ts`, from the procedure's own records): reviewer
  nodes carry `review {verdict, findings, flaggedForOwner, output, role}`; workers carry their current `ticketOutput`
  and `subagentCount`; nodes carry `stoppedBy`. Tickets carry `latest {checks, reviews[] (with findings and
  flaggedForOwner), mergeStatus, qa {status, redCheck, covered, total}}`, `waitingQuestion` (an open CTO question that
  blocks it, or an agent's `waitingFor`), `mergeReasons` and `item {title, stage, acceptance, hasUi, specLink,
  designLink}`; `GET /tickets/:id` adds the `outputs` timeline (commit, diff stat, checks with output tail, every review
  with its findings) and the QA runs.
- **Table:** clicking a row opens the same side pane (the table turns compact: Agent · State · Time). The legend is on
  demand ("How to read this").

## 5. Harnesses and terms

### 5.1 Harness decision
| Option | Verdict |
|---|---|
| **Claude Code CLI** | **Adopt** for the CTO, Claude workers and reviewers. It's the only sanctioned way to use the Max plan from this app. |
| **Codex app-server** | **Adopt** for GPT workers and reviewers. Officially allowed for local apps, with the richest agent-tree data. |
| OpenCode | Optional adapter later, for API-key or OpenRouter workers only. It removed Claude subscription support in 2026 at Anthropic's request. |
| Hermes Agent, Pi | Borrow ideas only: a size-capped memory file, a frozen snapshot at session start, memory writes staged for approval, a minimal core, session trees. Both reuse Claude Code's sign-in in ways the terms prohibit. |
| Goose, Crush, Aider | Skip. |

### 5.2 Terms
- **Allowed:** running the unmodified `claude` binary with the owner's own login, on the owner's Mac, for personal projects. Parallel worktrees are a documented Claude Code workflow, and Claude Code's own docs note that 10 parallel agents use quota "roughly ten times as fast".
- **Grey area:** sustained 24/7 unattended fan-out, measured against the "ordinary, individual usage" wording. One open report (anthropics/claude-code#43556) of a CLI-spawning orchestrator being classed as third-party was closed without an Anthropic reply.
  - **Mitigations:**
    - concurrency set by the owner;
    - work stops on Claude's reported limit status;
    - the owner has decided **never** to use API credits, so there is no API-key fallback; work pauses until limits reset.
- **Never:** distribute the app with Claude login, or use any harness that reuses Claude Code's sign-in.
- **ChatGPT / Codex:** local personal use of the owner's Codex login and Sign in with ChatGPT is allowed. A commercial version would use Sign in with ChatGPT's commercial route.

## 6. Owner decisions (2026-10-30)
1. **Process model: the app runs every agent as its own process** (§4.1). Workers may still use their own Claude sub-agents.
2. **No concurrency cap.** The CTO decides how much to parallelise; diminishing returns are its judgement. Two safeguards remain, and neither is a cap:
   - **Usage limits pause new work.** When a provider reports a limit reached or warning (its own `status`/`severity` fields), no new agents start until it resets. Running agents finish.
   - **The attempt procedure** (item 6) stops endless retries.
3. **Never use Anthropic API credits.** There is no API-key fallback. Work pauses until a plan limit resets.
4. **Reviewers are chosen per project:** GPT through the ChatGPT plan, any OpenRouter model, a Claude model, or several. **All selected reviewers must approve.** OpenRouter reviews spend the owner's OpenRouter credits, which are separate from Anthropic API credits.
   - **Same model is allowed** (owner, 2026-10-30: "Let the user decide. This is more of a best practice, not something we need to restrict or enforce."). Nothing refuses or skips a reviewer on the author's model. The app only informs: the settings view notes a selected reviewer that runs on a model the project's workers used, `worker_spawn` adds the same note, and the CTO's prompt recommends a reviewer from another provider.
5. **Merge policy is a toggle:** "I approve every merge", or "CTO merges eligible changes".
   - **Eligible means all of these hold:**
     - all reviewers approved;
     - CI passed;
     - the change applies cleanly;
     - no protected paths are touched (owner-editable list: database migrations, auth, payments, infrastructure and CI config, dependency manifests, secrets);
     - the roadmap item isn't marked "needs owner";
     - no reviewer flagged it for the owner's attention.
   - **No size limit.**
   - **The CTO's discretion:** it may send any change to the owner, but it can never merge an ineligible one.
   - **Audit:** every CTO merge is listed in a "Merged by CTO" feed with one-click revert.
6. **Attempt procedure per ticket:**
   - **Inside each attempt:**
     1. The worker produces output 1.
     2. Checks run, then all reviewers review: tests/CI first, and a CI failure counts as "requires changes".
     3. The worker revises, producing output 2.
     4. Checks and review again.
     5. The worker revises, producing output 3.
     6. Final checks and review.
   - **If output 3 still needs changes,** the attempt has failed.
   - **Attempt 1 fails:** the CTO reviews what happened. It may revise the ticket (clarify instructions, split it, add context) and/or choose a different model or a higher effort. Attempt 2 then starts with a fresh worker on a clean worktree; the failed branch and transcript are kept for reference, and the CTO briefs the new worker on what went wrong.
   - **Attempt 2 fails:** the ticket goes to the owner's **Needs you** inbox. It includes what each attempt tried, the reviewers' unresolved findings, the CTO's diagnosis, and options (clarify the requirement, relax an acceptance criterion, change the approach, drop the item), with transcripts linked.
   - **Not failures:** pausing for a usage limit, being stopped by the owner, or waiting for the owner's answer.
   - **Early escalation:** the CTO can escalate to the owner at any time.

## 7. Roadmap display decisions (owner, 2026-10-30)
1. **Model edits apply live, with undo.** Each change is attributed, highlighted until the owner has seen it, and can be undone from history.
2. **No dates.** The order of phases and items is the plan.
3. **Layout:** a vertical rail with a node per phase. Features, subfeatures and steps nest beneath it like a CLI task list: ✓ and struck through when Done, struck through and muted when Dropped, "← next" on Next up items.

## 8. Milestones
Each milestone ends with automated tests on fake CLIs (no subscription use), plus a small owner-approved live check where noted. The server work starts before its interface, and the interfaces use the terminal design system.

### O1: Foundations (server)
- **Work mode flag per project:** off by default. Ordinary discussions are unaffected.
- **Agent supervisor:**
  - **What it runs:** Claude Code processes (`-p` with stream-json and the flags in §4.1) and `codex app-server` threads, owned by the app.
  - **What it can do:** start, send a message, interrupt, stop, and resume by session ID. Every event is recorded.
  - **Child environments:** scrubbed of API keys, and never given an API-key fallback.
- **Event store and reducer:**
  - **Raw events:** `agent_events` stores the raw stream.
  - **Reducer output:** it maintains `agent_nodes`, the org-chart data in §4.2: the tree from task and parent IDs, the model actually used, effort, task label, last tool, state, start and end times, tokens, local or cloud, and the transcript reference.
  - **Updates:** it pushes `agent.updated` events.
  - **Rebuildable:** the tree can be rebuilt from the stored events.
- **Worktree manager:**
  - **Create:** `git worktree add` per attempt on branch `al/<ticket>-<attempt>`.
  - **Track and clean up:** it records the path and base SHA, and removes worktrees only under the app's own folder.
- **Tickets and the attempt procedure (§6, item 6):**
  - **Tickets:** created from **Ready** roadmap items.
  - **State machine:** attempts and outputs (output → checks → review → revise, up to output 3), attempt failure, CTO revision, escalation after attempt 2.
  - **Exclusions:** pauses, owner stops and owner waits don't count as failures.
  - **Wiring:** the roadmap moves Ready → In progress → In review → Done through the orchestrator actor, with evidence.
- **Merge-policy evaluation:** a pure function of the checks in §6, item 5: reviewers, CI, clean apply, protected paths, the "needs owner" flag and reviewer flags. It returns *eligible* or a list of reasons.
- **Usage-limit gating:** no new agent starts while a provider reports a limit reached or a warning state.
- **Acceptance:**
  - fake-CLI tests reproduce a three-level tree (worker → subagent → subagent) with exact tokens and states;
  - interrupt and stop work;
  - after a crash, nodes are marked `interrupted`;
  - the attempt procedure follows every path, including both escalations;
  - merge eligibility covers every check;
  - nothing ever runs with an API key.

**Status: built (server only; no interface, nothing wired to a CTO yet).** Code in `server/orchestrator/`, routes in `server/http/api-orchestrator.ts`, migration 6. Tests: `test/orchestrator.test.ts` (pure parts) and `test/orchestrator-agents.test.ts` (fake Claude Code and Codex CLIs, real git). Decisions made while building it:
- **Refusals (each one stops the agent, recorded as `failed` with the reason):** `apiKeySource` other than none (at initialize and at `system/init`); a Codex account other than `chatgpt`, or a model provider other than `openai` (checked before any turn); a started model other than the one requested; a model fallback; any agent or subagent using a model that may bill usage credits; a `rate_limit_event` reporting overage.
- **Gating:** `rate_limit_event` status `rejected` or `allowed_warning`, a `/usage` window at 100% or with severity other than `normal`, or the ChatGPT plan's `limitReached` / `ordinaryUsageAllowed: false` block new starts. A stream event stays in force until a newer `/usage` report supersedes it. No data is not a limit.
- **Turning work mode off stops the project's running agents** (recorded as `stopped`, never as failures).
- **Worker tools (`worktree_write`):** Read, Grep, Glob, `Edit(./**)`, `Write(./**)`, Agent, plus only the exact Bash rules the project configures (e.g. `Bash(npm test:*)`). Always denied: WebFetch, WebSearch, git push/merge/rebase/reset/remote/config, gh, curl, wget, ssh, sudo, `rm -rf`. CTO and reviewers get Read, Grep and Glob only. Codex gets sandbox `workspace-write` or `read-only` with approval policy `never`; any approval request that still arrives is declined.
- **Tokens:** the main thread's tokens are summed from each turn's `result.usage`; Claude subagents use `task_progress` / `task_notification` `total_tokens`; Codex threads use `thread/tokenUsage/updated` totals (absolute).
- **Not read as completion:** a task missing from `background_tasks_changed` (only tasks seen there for the first time are added).
- **Live check needed (O6):** the field names guessed from documentation, not yet seen from the real CLI: `session_state_changed.state`, the hook event envelope for `SubagentStart` (`hook_event` / `hook_input.agent_id` / `effort.level`), whether `agent_id` equals `task_id`, `task_type` values, the `Edit(./**)` rule syntax, and `background_tasks_changed` contents.

### O2: The CTO
- **Running the CTO:** one CTO session per project, on Claude Code with read-only repo tools (no Edit or Write). It talks to the app through the CTO tools in §3.3, delivered over the app's MCP server.
- **Memory:** tables for decisions, notes, questions and status posts. A fresh session's opening brief is built by code from these tables.
- **Waking:** an event queue that combines events arriving mid-turn and handles each exactly once (§3.4).
- **Interface:**
  - **CTO chat:** a chat in Work mode.
  - **In discussions:** `@CTO` in any discussion.
  - **Questions:** the CTO's questions appear in the Review / Needs you inbox with answer options.
- **Acceptance:**
  - the CTO cannot write files;
  - a burst of events produces a single CTO turn;
  - a fresh session's brief contains exactly the expected sections;
  - questions round-trip through the inbox.

**Status: built (server only; no interface yet).** Code in `server/orchestrator/cto/` (`memory.ts`, `brief.ts`, `tools.ts`, `service.ts`), routes in `server/http/api-cto.ts`, migration 7. Tests: `test/cto.test.ts` (fake Claude Code CLI that calls the app's MCP tools for real, plus real git). Decisions made while building it:
- **Process and session:** the CTO is an org-chart root of kind `cto`, started by the supervisor with the `read_only` profile (Read, Grep, Glob) plus its app tools (`mcp__app__*`) over a per-process MCP token. Its process is kept between turns; if it is gone (restart, crash, Work mode off), the next wake resumes the same session with `--resume`. Settings per project: model (default `claude-opus-5-5`), effort (default `high`), compaction limit (default none) and the repository it reads (its working directory; without one it runs in an empty folder). Changing them stops an idle process; the next wake uses them.
- **Fresh sessions (explicit triggers only):** first use; the owner's Reset (`POST /projects/:id/cto/reset`); a top-level roadmap phase becoming Done; the session reaching the owner's compaction limit (`compact_boundary` events counted). Rotation waits for the current turn to end. A fresh session's first message is the brief (`GET /projects/:id/cto/brief` shows it) followed by the events; its sections are always, in order: Project charter (with spec links from the roadmap), Roadmap and tickets, Active agents, Open questions to the owner, Decisions (pinned plus the latest 20 still in force), Your notes, Your recent status posts (latest 5).
- **Wake queue (`cto_events`):** owner chat messages, `@CTO` mentions, answers to its questions, the ticket procedure's events, and ticket-bound workers finishing a turn, failing or waiting for input (agents started without a ticket never wake it). Whether an event wakes the CTO is decided by the wake policy (§3.4): immediate, batched over 10 s, or queued for the next wake. Each fact has a dedupe key, so it is queued once. A turn claims every pending event in one transaction; events arriving mid-turn wait and go out together when the turn's `result` arrives. If the process dies mid-turn, the turn is marked failed and the owner is told in the CTO chat; its events are **not** re-delivered, so no action is taken twice. A start that fails (refused billing source, usage gate, CLI problem) puts its events back and is retried only when something new happens (an event, Work mode on, a usage update). The only timer is the fixed 10-second batching window; nothing polls.
- **Tools** (`mcp__app__<name>`): read: `roadmap_get`, `tickets_list`, `ticket_get`, `runs_list`, `run_get`, `run_transcript_tail`, `git_branch_status`, `usage_get`. Act (refused while Work mode is off): `ticket_create`, `ticket_update` (title, instructions, escalate), `worker_spawn`, `worker_message`, `worker_stop`, `review_request` (recorded in `cto_review_requests`; run in O3; any model, O4), `status_post`, `question_ask`, `decision_record`, `notes_write`, `discussion_reply`, and from O4 `merge_ticket`. No file-writing tool and nothing that pushes. CI results arrive as `ci_completed` events (O3); there is no `pr.get` (nothing is pushed).
- **`worker_spawn`:** starts attempt 1 of an open ticket (`start`) or the next attempt after a failed one (`cto_revised`); creates `al/<ticket>-<attempt>` from the repository's synced commit, starts the worker in it, then advances the ticket and records the attempt. Refusals: `rate_limited` (usage gate), `ticket_locked` (any other phase, paused, or the roadmap item no longer Ready), `work_mode_off`, `no_repository`, `invalid`. `concurrency_full` is never returned (no cap, §6); `budget_exhausted` when the owner's Work budget for the project (or all projects) is reached (§3.6). A refused or failed start removes the worktree and its branch. `max_turns` becomes `--max-turns`; `token_cap` is stored with the attempt and stops the worker when the summed reported tokens of the attempt's worker trees exceed it, and wakes the CTO.
- **Memory:** `cto_decisions` (decided by owner or CTO; superseding links both ways; the CTO cannot supersede an owner decision), `cto_notes` (≤ 2000 characters each, empty body deletes) with `cto_notes_log` recording every change by either side, `cto_questions` (options, blocked tickets, answer), `cto_status_posts` (linked to the turn and the event sequence numbers that woke it), `cto_messages` (the CTO chat: owner, CTO = each turn's `result` text, app notices), `cto_turns`.
- **`@CTO` in discussions:** the engine treats `CTO` as an extra handle with the same leading-mention rule as participants (a group participant with the handle `CTO` takes precedence). With Work mode off the message is refused (409). The owner's message is stored with `meta.askedCto` and no participant targets unless others were also addressed. The CTO answers with `discussion_reply`, which posts an agent message with the synthetic participant id `cto` (`meta.cto`), threaded under the owner's message; one reply per mention. Other models see it as "CTO" in their transcript.
- **Owner API:** `GET /projects/:id/cto` (settings, session, chat, questions, decisions, notes, status posts, review requests, turns), `POST /projects/:id/cto/messages` (409 unless Work mode is on), `PATCH /projects/:id/cto/settings`, `POST /projects/:id/cto/reset`, `GET /projects/:id/cto/brief`, `GET /projects/:id/cto/events`, `POST /projects/:id/cto/decisions`, `POST /cto/decisions/:id/pin`, `PUT /projects/:id/cto/notes/:key`, `GET /projects/:id/cto/notes/log`. Open questions appear in `GET /projects/:id/review` under `questions` (and in its `count`); `POST /cto/questions/:id/answer` takes `option` (index) and/or `text`. Bus event: `cto.updated`.
- **Live check needed (O6):** `--resume` with stream-json input continuing the same session; the `compact_boundary` subtype name; `--max-turns` with stream-json input; that `result.result` carries the final reply text.

### O3: Workers and reviewers
- **Workers:** the CTO's `worker.spawn` starts Claude or Codex workers in their own worktrees. Each finishes with a structured report (`--json-schema`).
- **Checks:** the project's test and CI command, configured per project, runs before each review.
- **Reviewers:**
  - **Who:** the per-project set the owner chose (GPT through Codex or Sign in with ChatGPT, OpenRouter models, another Claude model).
  - **Same or different model:** the owner's choice (§6.4); the app only notes a same-model reviewer.
  - **Approval:** all must approve.
  - **Verdicts:** structured.
- **Attempt procedure end to end,** with the roadmap updated and evidence recorded.
- **Acceptance:**
  - a full ticket succeeds on fake CLIs;
  - "requires changes" loops are capped at output 3;
  - attempt 2 starts with a fresh worker on a clean worktree;
  - escalation produces the Needs you package.

**Status: built (server only; no interface yet).** Code: `server/orchestrator/controller.ts` (the procedure), `settings.ts`, `sandbox.ts`, `contracts.ts`, additions to `claudeArgs.ts`, `supervisor.ts`, `worktrees.ts`, `tickets.ts`; routes in `server/http/api-workers.ts`; migration 8. Tests: `test/workers.test.ts` (fake Claude Code / Codex CLIs, a fake OpenRouter provider, real git, the real macOS sandbox). Decisions made while building it:
- **Owner settings per project** (`GET/PATCH /projects/:id/orchestrator/settings`, every change logged with before/after at `…/settings/log`): `reviewers` (at most one each of `gpt` = Codex on the ChatGPT plan, `claude` = Claude Code, `openrouter` = only once the OpenRouter key is set; every reviewer needs an explicit model id; credit-billing Claude models refused), `mergePolicy` (default `owner_approves_all`), `protectedGlobs` (default list from §6), `checkCommands` (exact strings, no parentheses or line breaks), `workerMaxTurns`, `allowedDomains` (network for Claude workers' sandbox). With no reviewers selected, `worker_spawn` refuses (`not_configured`).
- ~~"A different model reviews" was enforced~~ — superseded in O4 by the owner's decision (§6.4): same-model reviews are allowed and only noted. `reviewer_conflict` and the review-time `skipped` status no longer exist (old `skipped` rows are ignored).
- **Worker sandbox (fail closed).** Claude Code workers get Claude Code's own OS sandbox through `--settings` (names checked against Claude Code 2.1.308's settings schema and its local `get_sandbox_dialog` report, no model call): `enabled`, `failIfUnavailable`, no unsandboxed fallback, no auto-allow (only the exact check-command rules run), network only to the owner's `allowedDomains` (`strictAllowlist`), credential stores and the app's data unreadable except the worktree. Every agent now runs with `--restricted` (file tools confined to the working directory); workers may not edit `./.git`. Before a worker's first message the app asks Claude Code for its sandbox state and stops the worker (`sandbox_unavailable`) unless the sandbox is running with no fallback. Codex workers keep Codex's `workspace-write` sandbox.
- **Workers never run git.** When a worker's turn ends (`result` / Codex `turn/completed`), the app commits everything in the worktree as that output (identity "Assembly Line", hooks off), always passing the worktree's own git dir recorded at creation — never reading the worktree's `.git` file, which the worker could repoint.
- **Check commands** run in the attempt's worktree under macOS `sandbox-exec` (the mechanism Claude Code's sandbox uses there): writes only in the worktree and a private temp dir, never its `.git`; no network, localhost included; credential stores and the app's data unreadable. Not macOS → workers that need checks are refused and checks pause the ticket (`waiting_for_owner`); never run unsandboxed. No commands configured → recorded `not_configured` (the procedure continues; the change is never CTO-mergeable).
- **Verdicts are typed, never read from prose.** Claude Code reviewers call `review_submit` over the app's MCP endpoint; OpenRouter reviewers get the same function tool; Codex reviewers answer with the turn's `outputSchema` (Codex app-server `TurnStartParams.outputSchema`), accepted only if the whole final message is JSON passing the same strict validation. A reviewer that ends without a valid verdict fails its review. Reviewers read a throwaway detached checkout of exactly the reviewed commit, plus the diff in their prompt; OpenRouter reviewers see only the diff.
- **A failed review is not the worker's failure:** the ticket pauses (`review_failed`) and the CTO is told; the CTO (`ticket_resume`) or the owner (`POST /tickets/:id/resume`) re-runs the round. Pauses for the owner (`owner_stopped`, `waiting_for_owner`) are resumed only by the owner.
- **Usage limits:** a reviewer or restarted worker refused by the usage gate, a Claude turn ending with `api_error_status` 429 or after a `rejected` rate-limit event, or a Codex turn failing with `usageLimitExceeded`/`rateLimitExceeded` pauses the ticket (`usage_limit`) with what to redo; it resumes by itself on the next usage update that allows starts. A Claude turn ending with `error_max_turns` is judged as that output (the turn limit is the worker's budget). A reached owner budget (§3.6) pauses the ticket with `budget_exhausted` instead; it resumes when the budget allows Work again.
- **Owner stop:** a worker stopped by the owner, the CTO or Work mode off pauses the ticket (`owner_stopped`); on resume a new process continues the same Claude session in the same worktree (a Codex worker gets a fresh thread with the ticket again).
- **Merge readiness** after every reviewer approves: `evaluateMerge` on the output's commit (changed paths and clean apply via `git diff --name-only` / `git merge-tree` against the project's base branch in the clone, O4). Eligible under `cto_merges_eligible` → `ready_to_merge`; otherwise `awaiting_owner` with the reasons, listed in `GET /projects/:id/review` under `merges`. Merging itself is O4. "Needs owner" is a ticket flag: the owner sets or clears it (`POST /tickets/:id/needs-owner`); the CTO can only set it (`ticket_update needs_owner: true`).
- **CTO events:** `ci_completed`, `review_verdict`, `review_failed`, `attempt_failed`, `ticket_escalated`, `ticket_paused`, `merge_readiness`. Reviewer processes no longer wake the CTO by themselves. `review_request` now runs an extra, advisory review on the latest output; the owner's selected reviewers decide.
- **Escalation to the owner** is a question from the app in the Needs you inbox (each attempt's model, outcome, failure reason, unresolved findings and branch; options: clarify the requirement, relax an acceptance criterion, change the approach, drop the item), blocking the ticket, plus a CTO event.
- **Restarts:** active tickets redo their interrupted step (checks again, a new review round, or the worker restarted with a note). No step is counted twice.
- **Live check needed (O6):** the sandbox settings and `get_sandbox_dialog` with a real worker running a check command (and Claude sub-agents inheriting it); `--restricted` with workers' Edit/Write rules; `Edit(./.git)` deny syntax; Codex `outputSchema` producing exactly the verdict JSON; `result.api_error_status` on a rate-limited turn; `error_max_turns` in stream-json mode; reading through symlinks in review checkouts.

### O4: Merging
- **Merge policy setting:** a toggle, plus a protected-paths editor.
- **Owner approvals:** bound to the commit SHA.
- **CTO merges:** for eligible changes only. They appear in a "Merged by CTO" feed with one-click revert.
- **Pushing:** out of scope (owner, 2026-10-30): merges stay local to the app's clone; nothing pushes.
- **Acceptance:**
  - an ineligible change cannot be merged by the CTO;
  - revert restores the previous state;
  - the protected-path check blocks auto-merge.

**Status: built (server and interface).** Code: `server/orchestrator/merger.ts` (the executor), additions to `controller.ts` (base branch, merge facts, re-evaluation), `worktrees.ts` (scratch worktrees, merge, revert, compare-and-swap), `attempts.ts` (`base_update`, `owner_rejected`, `merged.by`), `mergePolicy.ts` (coded reasons); routes in `server/http/api-workers.ts`; migration 9; interface in `web/src/components/Merge.tsx`, the Review inbox, Work (Needs you, ticket details, Merged feed, settings). Tests: `test/merging.test.ts` (fake CLIs, real git, the real macOS sandbox). Decisions made while building it:
- **Where merges land: the project's base branch in the app's own clone** (`<dataDir>/repos/<id>`, `refs/heads/<branch>`), never the owner's checkout and never a remote. The clone's working directory stays a detached checkout of the synced commit (what discussions and the CTO read); merges happen in a throwaway worktree and the branch ref moves by compare-and-swap (`git update-ref <new> <old>`), so nothing is checked out or half-written. The owner brings merged work into their checkout themselves: the Merged feed shows the exact command (`git pull "<clone>" <branch>`) and how many commits are not upstream yet.
- **The base branch** starts at the synced commit and fast-forwards to it whenever the synced commit descends from it (e.g. after the owner pulled merged work and pushed); it never rewinds. New attempts start from it, so later tickets build on earlier merges. Clean-apply checks and `git_branch_status` use it too.
- **The executor re-checks at merge time, from recorded facts:** every merge-policy reason is evaluated again against the current base. A CTO merge needs none. An owner approval records the reason codes it was shown (`override_codes`) and covers exactly those; any new reason (e.g. a protected path added meanwhile) voids the approval and the candidate goes back to the owner with the reasons. Codes: `policy_owner`, `no_reviewers`, `reviewer_missing:*`, `reviewer_changes:*`, `reviewer_flag:*`, `ci_failed`, `ci_pending`, `ci_not_configured`, `not_clean`, `protected:<path>`, `needs_owner`, `repo_unavailable`, `git_error`.
- **Merge, then checks on the merge result,** in the scratch worktree under the same OS sandbox. When the merge result has exactly the reviewed output's tree and its checks passed, they are not run twice (`same_tree`). No check commands → `not_configured` (only an owner override can merge then).
- **Conflicts, or checks failing on the merge result → back to the worker** (`base_update`): the candidate is `refused`, the new base is merged into the worker's worktree with `git merge --no-commit` (conflicts stay marked in the files), the attempt's base moves to it, and the worker gets the conflicting files or the failing check as findings for its next output. Failing checks count as an output under the attempt procedure (at output 3 the attempt fails as usual); a conflict is a conflict rework that does not count (up to 3 in a row, §3.7g), and conflicts are now also found before checks, before the owner is offered the change and after each merge. An owner override of `ci_failed` also covers checks failing on the merge result.
- **Owner reject** (`POST /tickets/:id/merge {decision:'reject', commitSha, note}`): the note goes to the worker as the next output's findings (same procedure). **Owner approve** (`{decision:'approve', commitSha, note?}`) is first checked against the current base tip (a change that no longer applies is refused with a plain 409 and goes back to its worker, §3.7g); otherwise it returns at once and the merge runs in the project's queue. A commit SHA that is not the current candidate is refused (409).
- **Done:** checks passed (or same tree) → the orchestrator sets Done with evidence `{mergeCommit, checksPassed: true}`. An owner-approved merge without passing checks is the owner's own Done, recorded with `{mergeCommit, checksPassed: false}`.
- **After a merge:** the attempt's worker stops, its worktree and branch are removed (the merge commit keeps the history), the CTO gets a `merged` event, and every other undecided candidate is checked against the new tip (one that conflicts goes back to its worker, §3.7g). Earlier failed attempts keep their branches.
- **Revert** (owner, `POST /tickets/:id/revert`): a `git revert -m 1` commit on the base branch, made the same way; the candidate becomes `reverted`, a step ticket's roadmap item goes back to Ready (a docs ticket has none; §3.7g), the base's other candidates are checked for conflicts again, the CTO gets `merge_reverted`.
  A revert that conflicts with later changes (2026-11-01) is aborted in its scratch checkout (nothing committed, the base
  branch unchanged) and refused with 409 and a plain message: the conflicting files, the later merges of this project
  (merged after it) whose merge commits changed them — ticket title, id and merge commit, newest first — any other later
  changes, and what the owner can do (revert those later merges first, newest first, then this one; or keep it and ask
  the CTO for a ticket that removes the change). Never git's raw output.
- **One merge per project at a time,** in request order (a per-project queue; reverts queue too). The CTO's `merge_ticket` waits for its result; the owner's approval does not.
- **Re-evaluation:** changing the orchestrator settings or a ticket's "needs owner" flag evaluates every undecided candidate again (a new candidate replaces the old one, `superseded`).
- **CTO events:** `merged`, `merge_refused`, `merge_rejected`, `merge_reverted`.
- **Live check needed (O6):** a merge and a revert in a real project clone (large repository, LFS, submodules not recursed); the pull command from the owner's real checkout; checks on the merge result for a real toolchain inside the sandbox.

**Work usage (per-project consumption).** The Usage dashboard counts Work next to discussion runs, from provider-reported fields only (`server/usage/work.ts`, table `work_usage`, one row per report):
- **Claude Code** (CTO, Claude workers and reviewers): each `result` event's `modelUsage`, one row per model (input = `inputTokens` + `cacheReadInputTokens` + `cacheCreationInputTokens`, cached = `cacheReadInputTokens`, output = `outputTokens`). Without `modelUsage`, the turn's `usage` under the model from the root's latest `system/init`. Claude reports no reasoning count; it shows as "not reported".
- **Codex** (Codex workers, GPT reviewers): `thread/tokenUsage/updated` `tokenUsage.total` is cumulative per thread, so each row is the increase over what is already recorded for that thread. A total smaller than what is recorded is stored as not reported, with a note.
- **OpenRouter reviewers:** the adapter's `usage` event, including `usage.cost`.
- A field a report lacks is NULL, never 0; sums mark how many requests did not report it. Shares are exact ratios within one provider (or model) and one token type; nothing is totalled across providers, models or token types, and nothing is converted to plan-limit percent.
- **Live check needed (O6):** that a `result` event's `usage` and `modelUsage` are that turn's counts, not running totals for the process, when one Claude Code process handles several turns (the discussion adapter and the org chart read them the same way).

### O5: Org chart and transcripts (interface)
- **Org chart tab:**
  - **Needs you strip:** at the top, for agents waiting on input, ready for review, or failed.
  - **Each node shows:** state, name, model and effort, task, live age, tokens, a local/cloud icon, and a PR or CI badge.
  - **Peek:** the latest output or pending question, with an inline reply.
  - **Click:** the full transcript, with a reply box that writes to that agent.
- **Notifications:** for needs you, failure and ready-for-review.
- **Acceptance:** the chart updates live as agents start and finish, and matches the reducer's data exactly.

### O6: Hardening and live verification
- **Restarts:** crash recovery and resume.
- **Usage limits:** limit pauses checked against real Claude and Codex readings.
- **Live checks:** owner-approved, small: one Claude worker on a toy repo, one GPT reviewer, one merge under each policy.
- **Status (part 1 built 2026-10-30; no live calls yet):**
  - **Stops:** every stop records who asked (`owner` | `cto` | `app`). An owner or CTO stop of a worker while its ticket is checking or in review — or of a reviewer of the procedure's round — pauses the ticket as `owner_stopped` (resumed only by the owner); running reviewers of the round are cancelled, and review findings never restart a paused worker. The app's own housekeeping stops change nothing.
  - **Sandbox reads:** check commands (Seatbelt) and Claude workers' Bash (Claude Code's sandbox: `denyRead` home, `allowRead` the worktree and the listed paths) cannot read file contents in the owner's home except the per-project `readablePaths` (toolchain defaults: `~/.nvm ~/.npm ~/.cache ~/.cargo ~/.rustup ~/go ~/.pyenv ~/.local ~/.bun ~/.deno ~/.gradle ~/.m2 ~/Library/Caches`). Credential stores and the app's data stay denied; settings refuse entries that are home, a parent of home, or would contain a credential store or the app's data. Seatbelt keeps file metadata visible (paths resolve); whether Claude's sandbox also denies metadata is a live check.
  - **Work API:** `POST /agents/:id/messages` (owner → a live worker/reviewer; the CTO's goes through its chat) with typed refusals (`empty`, `too_long`, `not_root`, `not_live`, `busy`, `work_mode_off`); every message an agent receives is recorded first as `al`/`input` `{from: app|cto|owner, text}` and shown in the transcript (the usage recorder ignores it); `blocked {reason, detail}` on the CTO view (`work_mode_off`, `rate_limited` / `usage_warning` / `extra_usage` from the gate's explicit fields, or the last recorded `error`) and on nodes (`sandbox_unavailable`); `ticketAttempt` / `ticketOutput` on worker and reviewer nodes; `POST /agents/:id/dismiss` (an `al`/`dismissed` event) replaces the browser-only dismissal.
  - **Live run:** `scripts/o6-live.ts` and the checklist in docs/LIVE-VERIFICATION.md (§ O6). Not run.

## Sources (checked 2026-10-29/30)
- **Claude Code docs:** code.claude.com/docs (agents, headless, hooks, agent-sdk, claude-projects, claude-code-on-the-web, legal-and-compliance, monitoring-usage), and the anthropics/claude-code CHANGELOG (2.1.312).
- **Anthropic terms:** anthropic.com/legal/consumer-terms; support.claude.com articles 15036540 and 17154008.
- **OpenAI:** learn.chatgpt.com/docs (app-server, auth, subagents, pricing); developers.openai.com/siwc.
- **Prior art:** github.com/paperclipai/paperclip; cognition.com/blog/devin-can-now-manage-devins; cursor.com/changelog/projects; github.blog/changelog; docs.factory.com/missions; docs.openhands.dev; github.com/FoundationAgents/MetaGPT; github.com/OpenBMB/ChatDev; conductor.build; github.com/disler/claude-code-hooks-multi-agent-observability.
- **Harnesses:** github.com/anomalyco/opencode; github.com/NousResearch/hermes-agent; github.com/earendil-works/pi; Goose; Crush; Aider.
