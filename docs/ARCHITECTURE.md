# Assembly Line — Architecture

Status: **approved by owner** (2026-10-29): fresh build, porting Parley ideas

A local-first macOS app where the owner, GPT and Claude collaborate in persistent
group chats to produce product and architecture specifications.

This document records the technical assessment, the architecture, and the
reasoning behind each major choice. Evidence comes from four research passes
done on 2026-10-29 (Parley source review and test run, OpenAI SIWC docs and
DevKit, Claude Code CLI docs plus live tests, dependency evaluation).

---

## 1. Assessment summary

| Question | Answer |
|---|---|
| Is Parley the right foundation? | **No to a fork; yes as a reference.** Port its proven ideas into a fresh TypeScript build. See §2. |
| GPT via subscription? | **Feasible and official.** OpenAI "Sign in with ChatGPT" (SIWC) plan usage explicitly covers "personal projects that run locally". No API key, no registration approval, Plus eligible. See §4.1. |
| Claude via subscription? | **Feasible for personal use.** Spawn the user's own unmodified `claude` CLI under their Max login. Current Anthropic terms permit this "individual usage"; they forbid extracting the OAuth token or offering claude.ai login in a distributed product. See §4.2. |
| DevKit license | **Confirmed noncommercial** ("SIWC DevKit Noncommercial License v1.0", with share-alike on modifications). We implement the documented protocol ourselves and copy no DevKit code. |
| Biggest risk | GPT over SIWC is **stateless** (`store:false`, no `previous_response_id`), so every GPT turn resends its context. Context assembly must be bounded and deliberate (§6). Plus usage limits are tight on top models. |

---

## 2. Foundation decision: fresh build, porting Parley's ideas

Parley (MIT, v1.2.1, about 8k LOC server, 837/837 smoke tests pass) solves several
hard problems well:
- causal routing;
- per-seat delta cursors;
- server-enforced automatic-turn caps;
- runId-pinned Stop with epoch fences;
- speaker-framed relays;
- a fake-CLI test harness.

It is a poor base for *this* product:

- **Data model mismatch.** It has flat rooms stored as JSONL plus a mutable `state.json`, with the whole history held in memory. It has no projects, discussions, artifacts, knowledge base or sources. "New conversation" just renames log files.
- **Hard-coded two seats.** It uses `slice(0,2)` and `otherSeat()` throughout. More participants would need a rewrite.
- **A 7.7k-line single JS file** with many interacting state machines for features we don't need: work mode, pair review, lurk, sleep, and legacy exchange accounting.
- **Gaps in our hard requirements:**
  - No Wrap Up.
  - The queue is lost on restart.
  - Context deltas have no size cap (about 775k tokens measured in one case).
  - No tool lockdown: users' MCP servers, hooks and CLAUDE.md leak into every turn.
  - API-key environment variables are inherited, so turns could be billed to the API.
- It has a single maintainer, is two months old and is mostly AI-written. Forking means re-learning all of it anyway.

**Ported from Parley (MIT, attributed in `NOTICE`):**
1. CLI adapter specifics (stream-json parsing, process-group kill, stdin caps).
2. The cursor/delta context protocol with speaker framing.
3. The budget policy:
   - every automatic launch counts;
   - failures are not refunded;
   - the policy is snapshotted when the message is accepted;
   - usage is persisted per root;
   - a safety ceiling caps "until settled".
4. Mention masking (ignore `@` inside code and quotes) and the `[pass]` token.
5. Stop semantics (runId-pinned, stop-before-spawn, epoch fence).
6. The fake-CLI integration-test approach.

---

## 3. Stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node 26, TypeScript | Already installed. One language front to back. |
| Storage | `node:sqlite` (built-in, SQLite 3.54, FTS5 verified) in WAL mode | No native build dependency, transactional, and full-text search included. |
| Server | `node:http` + a small router, SSE with event ids | Minimal surface. SSE replay via `Last-Event-ID`. |
| UI | React + Vite | Custom group-chat components (assistant-ui assumes a single assistant). |
| Markdown | `streamdown` / `react-markdown` + `remark-gfm`, `shiki` | Streaming-safe and sanitized. No raw HTML from models. |
| Doc editor | CodeMirror 6 + `@codemirror/merge`; `diff` for stored patches | Byte-faithful Markdown, so diffs are real. Milkdown was rejected because its round-trip normalization creates false diffs. |
| Ingestion | `unpdf` (per-page text), `mammoth` → `turndown` (DOCX keeps headings) | Pure Node, keeps page and section refs. MarkItDown was rejected: it needs Python and loses page boundaries. |
| Retrieval | SQLite FTS5 (BM25) | Enough to start. `sqlite-vec` plus local embeddings only if FTS proves insufficient. |
| GitHub | local `git` clones + `gh api` for issues/PRs | `github-mcp-server --read-only` deferred until it adds clear value. |
| Skills | Agent Skills spec (SKILL.md), own ~150-line loader | Progressive disclosure via an `activate_skill` tool, shared by both providers. |
| Packaging | Localhost web app (`127.0.0.1`), opened in the browser | Electron/Tauri add weight and attack surface with no benefit now. |

**Explicitly not used:**
- the paid `@anthropic-ai/sdk` or `openai` API clients for inference;
- assistant-ui, Milkdown, MarkItDown, Mem0 (LLM-driven, telemetry on by default), OpenViking (AGPL), agent-room, and any vector DB.

---

## 4. Providers

All providers implement one interface:

```ts
interface ProviderAdapter {
  listModels(): Promise<ModelInfo[]>           // live, never hard-coded
  startTurn(req: TurnRequest): TurnHandle      // streams TurnEvents
}
type TurnEvent =
  | {type:'text', delta}
  | {type:'tool_call', ...}
  | {type:'usage', measured: Usage}
  | {type:'limits', providerReported: ...}
  | {type:'model', id}
  | {type:'done' | 'error' | 'cancelled', ...}
```

**Invariant:** the adapter verifies that the model it reports matches the model it was
asked for. A mismatch is an error, never a silent substitution.

### 4.1 GPT — Sign in with ChatGPT (primary)

- **Sign-in:** OAuth/OIDC with PKCE S256.
  - Loopback redirect `http://127.0.0.1:<port>/auth/callback` (`localhost` is not allowed).
  - On first sign-in we send dynamic client registration (`client_id=dynamic_agent_client`, `agent_name_hint`, a stable `ext_agent_host_id` JWK-thumbprint URN). OpenAI returns an `oaiapp_…` client id, which we persist.
  - Scopes: `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct`, with `resource=https://api.openai.com/v1`.
  - The app **checks that `chatgpt.tokens.use.direct` was granted** before enabling GPT.
- **Tokens:**
  - Access tokens last 1 hour. Refresh tokens last 30 days and rotate on every use.
  - Stored in the macOS Keychain (via `security`), with a `0600` file fallback.
  - Never logged and never sent to the browser.
- **Models:** `GET /v1/models` lists the models this account can use (`visibility=="list"`), cached with a timestamp. The UI shows exactly that list. Models that ChatGPT itself has but third-party apps do not (for example `gpt-6-chat-thinking`) are noted as unavailable.
- **Inference:** `POST https://api.openai.com/v1/responses` with `stream:true` and `store:false`.
  - Persona and rules go in `instructions`. Context is passed as input items.
  - **Not allowed by OpenAI on this route:** `temperature`, `max_output_tokens`, `previous_response_id`, system messages.
  - Function tools must be in namespaces.
- **Reasoning effort:** undocumented on this route. Probed live once per model and cached as "supported / unsupported / values". A 400 `subscription_sharing_unsupported_capability` disables the control for that model; it is never silently dropped mid-conversation.
- **Errors:**
  - `subscription_sharing_usage_limit_exceeded` (429) appears as a limit notice with a link to ChatGPT usage settings.
  - Other `subscription_sharing_*` errors are mapped to clear messages.
  - **There is never a fallback to another provider or to paid billing.**
- **Owner action (outside the app):** in ChatGPT → Settings → Usage, keep "allow apps to use credits after limit" **off**, and optionally set a per-app weekly cap.
- **Optional, off by default:** a Codex CLI adapter. It costs about 15k overhead tokens per turn and has a coding-agent persona. It is enabled only when the owner explicitly selects it on a participant.

### 4.2 Claude — Claude Code CLI (primary)

- **One long-lived process per (discussion, participant):**
  - `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages`, plus the lockdown flags.
  - Each turn is one stdin message. Stop is an `interrupt` control request.
- **Lockdown, applied on every spawn:**
  - `--setting-sources ""`, `--strict-mcp-config`, `--disable-slash-commands`, `--permission-mode dontAsk`, `--permission-prompts none`.
  - Environment: `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. The child environment is scrubbed of `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY` and similar.
  - `--settings '{"switchModelsOnFlag":false}'`, so the safety-classifier fallback cannot switch models silently.
  - `--fallback-model` is never passed.
  - `CLAUDE_CODE_DISABLE_1M_CONTEXT=1`, and Fable is blocked unless explicitly enabled, because both can bill usage credits without asking.
  - Discussion turns: `--tools ""` plus our MCP server (`--mcp-config` → `http://127.0.0.1:<port>/mcp/<session-token>`). The process runs in an empty working directory.
  - Repository turns: `--restricted --tools "Read,Grep,Glob"`, with the working directory at the read-only checkout and `--disallowedTools "Agent,Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch"`.
  - `--system-prompt-snapshot off`, `--max-turns` to cap tool loops, and `--session-id <uuid>` (`--resume` after a restart).
- **Models:** aliases plus full IDs, checked against `system/init.model` and each `assistant.message.model`. The model list comes from the Agent SDK `supportedModels()` call (run once and cached), with the CLI aliases as a documented fallback list.
- **Effort:** `--effort low|medium|high|xhigh|max`.
- **Usage:**
  - Token counts from `usage` and `modelUsage` are labelled **measured**.
  - `rate_limit_event` utilization for the 5-hour and weekly windows is labelled **provider-reported**.
  - `total_cost_usd` is a list-price estimate. It is ignored, and never shown as cost.

### 4.3 OpenRouter (optional, later)

Disabled by default and needs an explicit key. Before every turn we check `GET /api/v1/key` `limit_remaining`. A 402 response is a hard stop. The app never tops up credits and never substitutes models.

---

## 5. Domain model

```
Project ─┬─ Sources (project-scoped)          Knowledge items (KB) ── evidence refs
         ├─ Repos (local clone, synced SHA)    Artifacts ── versions ── proposals
         └─ Group chat ─┬─ Participants (name, handle, provider, model, effort, role)
                        ├─ Sources (group-scoped)
                        └─ Discussion ─┬─ Messages (append-only, seq)
                                       ├─ Runs (one model invocation each)
                                       ├─ Provider sessions (per participant, lazy)
                                       └─ Budget ledger (per root message)
```

SQLite tables (abridged):
- `projects`, `groups`, `participants`, `discussions(status: active|wrapping|ended, mode, budget)`.
- `messages(id, discussion_id, seq, author, targets, reply_to, cause_id, root_id, run_id, status, text, created_at)`, plus an FTS5 mirror.
- `runs(id, participant, discussion, trigger_msg, status: queued|running|done|failed|cancelled|unknown, model_requested, model_reported, usage_measured, limits_reported, error)`. Runs serve as the crash journal.
- `provider_sessions(discussion, participant, provider_session_id, model, effort, cursor_seq, prompt_fingerprint)`.
- `budget_ledger(root_id, launches, limit, policy_snapshot)`.
- `artifacts`, `artifact_versions(content, parent_version, author, kind: draft|approved, source_refs)`, `artifact_proposals(section_path, base_hash, new_text, rationale, status)`.
- `kb_items(kind, title, body, status: proposed|approved|rejected|superseded, evidence_refs)`, `kb_history(old, new, actor, at)`.
- `sources(original_path, sha256, mime)`, `source_chunks(page|heading_path, text)`, plus FTS5.
- `repos(clone_path, remote, synced_sha, synced_at)`.

**Rule:** only the owner can move a KB item or artifact version to `approved`. Models can only *propose*.

**Durability:**
- WAL mode with `synchronous=FULL` for message and run writes.
- Message submission is idempotent (a client-generated id).
- SSE events carry ids, and clients replay with `Last-Event-ID`.
- On startup, runs left `running` are marked `unknown`. Their partial text is kept and flagged. Nothing re-runs automatically.

---

## 6. Context management (the core problem)

**Principle:** store everything, send only what is relevant, and always leave a path back to the original record.

### 6.1 Three tiers
1. **Permanent records:** transcripts, sources, artifact versions, KB history. Never deleted for context reasons.
2. **Structured knowledge (KB):** typed, human-inspectable items, each with an approval status and links back to the original evidence (message ids, source chunk ids, artifact versions, repo@sha paths).
3. **Active context:** assembled per turn under a token budget.

### 6.2 The per-turn context packet
Sections are ordered from most stable to most changing, which maximises prompt-prefix caching:

1. **Standing instructions:**
   - the participant's role;
   - the roster (who is who, and how to address them);
   - the routing rules (`@Name` routes, `[pass]`);
   - the untrusted-content rules;
   - the skill catalog (name + description only);
   - the tool list.
2. **Project briefing:**
   - approved KB items in full;
   - proposed and open items as one-line titles with ids;
   - the artifact outline (heading tree + version) for current artifacts.

   This is generated deterministically from the database, with **no LLM summarization**, and the owner can view it in the UI.
3. **Discussion context:**
   - *Claude:* nothing to send here. Its native session already holds the conversation, and it receives only the delta since its cursor.
   - *GPT (stateless):* the current discussion's transcript up to a token budget. Past the budget, the oldest turns are replaced by a **checkpoint**: the latest wrap-up or synthesis message if one exists, plus a list of message ids it can fetch.
4. **New messages** since the participant's cursor, speaker-framed (`[Owner]:`, `[Claude]:`) and with code fences preserved.
5. **The turn instruction.** Example: "You were addressed by Claude in msg #142".

### 6.3 Retrieval tools (the same for both providers)
| Tool | Purpose |
|---|---|
| `search_history(query, scope)` | FTS over all project messages. Returns snippets plus message ids and dates. |
| `read_messages(ids \| around_id, n)` | Original text. |
| `search_sources(query)` / `read_source(id, page\|section)` | Uploaded documents, with page/section refs. |
| `read_artifact(id, section?, version?)` | Current or historical artifact text. |
| `list_knowledge(filter)` / `read_knowledge(id)` | KB items and their evidence. |
| `create_document(title, markdown)` / `edit_document(document, section, base_hash, new_markdown, summary)` | **Writer only** (the room's lead, §6.8a). The discussion's one living document. Edits apply directly as new draft versions; a stale `base_hash` is refused. |
| `propose_edit(document, section, base_hash, new_markdown, rationale)` | Everyone except the writer: a pending section proposal (§6.8a). |
| `accept_proposal(id)` / `reject_proposal(id, reason)` | **Writer only:** decide a pending proposal on its document (§6.8a). |
| `propose_knowledge(kind, title, body, evidence)` | Creates a *proposed* KB item. |
| `roadmap_*` write tools / `roadmap_propose(tool, arguments, rationale)` / `roadmap_accept_proposal(id)` / `roadmap_reject_proposal(id, reason)` | The roadmap's single writer per room (§6.8b): the lead writes; everyone else proposes one write call; the lead decides. |
| `request_decision(question, options, recommended?, document_id?, section?, same_as?)` | Asks the owner (§6.8); `same_as` links to an open request instead of asking again. |
| `repo_tree / repo_grep / repo_read(path, lines)` | GPT's read-only repo access. Results are stamped with `repo@sha`. Claude uses native Read/Grep/Glob. |
| `activate_skill(name)` | Loads a SKILL.md body on demand. |

- **Claude** gets these through our local MCP endpoint, with a per-session bearer token.
- **GPT** gets them as namespaced function tools. Our server runs the tool loop with a per-turn cap.

**Answering history questions** ("why did we reject graph storage?"): the instructions say to answer from `search_history`/`read_knowledge` results with message citations, and to say so when nothing is found. Every citation is a clickable link in the UI.

### 6.4 Sessions
- A **new discussion** (a room's new chapter, §6.7) starts with fresh provider sessions, created lazily on first address.
- **Resuming** a discussion: Claude uses `--resume` while the CLI session file exists. Otherwise it gets a fresh session plus the GPT-style bounded transcript.
- **Changing model or effort mid-discussion:** for Claude, a new session seeded with the bounded transcript, because resuming across models is untested. For GPT nothing extra is needed, since it is stateless anyway. The UI shows a "session restarted" marker.
- A Claude `compact_boundary` event is recorded and shown. The durable record is unaffected.

### 6.4a Reply activity and the tool-round limit (2026-10-30)
- **What the owner sees while a model works.** Each reply streams its activity: reasoning text and every tool call with its
  result, inside the reply (Stop is the reply row's own control). Afterwards the reply keeps a collapsed "Activity (n)"
  disclosure. Failed replies keep theirs (e.g. one stopped by the tool-round limit).
- **Readable rows (2026-11-01).** One row per tool call: status, "Verb noun Object detail" (e.g. *Edited Practice session
  design › Screens → v2*), duration, and the raw arguments and result behind Details; all reasoning folds into one
  Thinking row. The label is a `ToolLabel` (`server/core/toolLabel.ts`: a verb from a fixed table, noun, object, detail,
  the model's own `summary` argument, and an optional link to a document version, mockup screen, roadmap item, knowledge
  item, message, ticket or URL). Every app tool has an explicit `describe(args, ctx, outcome?)` built from its structured
  arguments and the objects they name, called when the call starts and again with `{ ok }` when it ends (outcome labels
  look up what the run recorded under its id: the version written, the screen saved, the item created). Claude Code's
  own tools use a fixed table (`providers/claude-cli/builtinTools.ts`, paths relative to the checkout); any other name is
  "Used <name>". Labels never read model prose or tool output. Arguments are stored whole as an object, each string field
  cut at 2,000 characters with its full length recorded (`cut`); results at 2,000 characters (`textLength`). Rows stored
  before this have only `args` (compact JSON, first 500 characters) and are shown raw.
- **Sources, explicit only.** GPT: reasoning *summaries* (`reasoning.summary: "auto"`; events
  `response.reasoning_summary_part.added` / `…_text.delta` / `…_text.done`), not raw chain of thought. Claude: `thinking`
  blocks from Claude Code's stream (`thinking_delta`, or the whole block in the assistant message when not streamed;
  `redacted_thinking` shows "(redacted)"). OpenRouter: the delta's `reasoning`, else readable `reasoning_details`.
  Tool calls and results: the adapters' own `tool_call` / `tool_result` events (one source for every tool kind, so nothing is
  counted twice). The app never summarizes or interprets this text.
- **Narration is activity, not the message (2026-11-01).** Text a model writes between tool calls ("Now subfeatures. Now
  UI steps…") is progress narration. The boundary is the stream's own structure: the provider's `tool_call` event closes
  the text segment before it (`server/core/replyText.ts ReplySegments`, used by the engine for every provider). Each closed,
  non-blank segment becomes a `narration` activity entry (shown in the folded Activity list as a plain line; the client's
  live text starts afresh on it), and the stored message body is the text after the last tool call. A reply that wrote
  nothing after its last call keeps its last segment as the body (never empty); a reply without tool calls is stored
  whole, unchanged. Both adapters emit text deltas and tool calls in stream order (Claude Code: text blocks, then the
  assistant message's `tool_use`; GPT: the round's text, then its `function_call` items), so the same rule holds for both;
  the adapters' own `done.text` still carries the whole text. No words are read.
- **GPT summary capability** is learned like effort: asked for until a model explicitly rejects `reasoning.summary`; then it
  is recorded as unsupported, the reply shows "GPT reasoning summaries aren't available for this model", and that round is
  sent once more without it (never again for that model).
- **Display only.** Activity lives in `run_activity` (per run, capped at 200,000 characters / 2,000 entries with one
  `truncated` entry), streams as SSE `run.activity`, and is listed by `GET /runs/:id/activity`. It is never part of any
  model's context.
- **Tool rounds per reply** are a group setting (`maxToolRounds`, 1–500, default 40; Settings → Defaults fills new groups).
  They bound GPT's and OpenRouter's tool loops; Claude Code runs its own loop.

### 6.5 Finalization
**Wrap Up**: the synthesizing model writes the synthesis and proposes knowledge items itself, through `propose_knowledge`. In a synthesis turn the tool accepts only `decision`, `question` and `disagreement`, and this is enforced in code. The app never parses the synthesis text.
1. **Wrap up** (in a room, §6.7) applies to the current chapter and ends nothing; a chapter ends only by New topic or Close
   chapter. (Ending a discussion makes no model call; it reports how many of its items still await review.)
2. The owner reviews them: approve, edit, reject, or Approve all.
3. Approved items join future briefings.

### 6.6 The Design stage (S3, 2026-10-31)
- *Since §6.7 the Design stage is the **Design room**; the group-chat wording below is the history.*
- **Design discussions** are group chats with `stage = 'design'` (`groups.stage`, migration 15; everything older is
  `define`). The sidebar lists them under 2 Design; a design discussion counts as the Design stage. *New design
  discussion* (`POST /projects/:id/design-groups`) creates one with the **UI/UX designer** preset (Claude Code, the
  project's designer model/effort; `server/core/design.ts`) plus copies of the Define participants the owner picks.
- Design discussions get a standing note: their living document is a **design** document (`create_document` defaults to
  kind `design` there), and the mockup tools apply.
- **Mockups** (`mockups` table): one immutable row per screen version on a design document. Tools: `mockup_create`,
  `mockup_update`, `mockup_list`, `mockup_read` (design discussions only). Pages are self-contained (inline CSS/JS, data:
  URLs), at most 200 kB, and are refused when they reference anything external (explicit patterns; `validateMockupHtml`).
- **Approval sets** (2026-11-01, replacing `design_approvals`): an approval of the design is its own record,
  `design_approval_sets` (document, approved document version) + `design_approval_screens` (one row per screen: the
  approved version). "Approved" = the document's latest set. Approving a design document version (any route) makes a set of
  the screens current then; the owner can also approve changed screens **without a new document version**
  (`POST /documents/:id/design-approval { versionId, screens: [{ screen, version }], markDesigned? }`: the head and every
  screen version exactly as shown in the "Approve design…" sheet, else 409; `markDesigned` moves the listed roadmap steps
  that link to this design to Designed through the roadmap's own gate). `GET /documents/:id/design-approval` previews it.
  Each screen's state (`approved` / `changed` / `new`) is against the latest set; the Inbox's `design_version` item and the
  Design stage summary count screens not in it. Existing approvals migrated to one set per approved version.
- **Notes on screens** (`mockup_notes`): the owner's notes on one screen version at one device width, drafts until sent
  with "Send to Designer" (`POST /documents/:id/notes/send { noteIds }`): one owner message to the room's Designer, its text
  written by the app from the notes' fields, `meta.mockupNotes` carrying `{ screen, title, version, device, text }`.
- **Preview, isolated:** the app never renders a mockup inside its own document. The page asks (with its API token) for a
  short-lived link (`POST /mockups/:id/frame`, 10 minutes, one version) and loads `/mockup-frame/<ticket>` in an iframe
  with `sandbox="allow-scripts"`. That response carries its own policy (`MOCKUP_FRAME_CSP`: `default-src 'none'`, inline
  style/script and data: media only, `form-action 'none'`, `frame-ancestors 'self'`, `sandbox allow-scripts`), so the page
  has an opaque origin and can reach neither the app, its API nor the network. (A `srcdoc` frame would inherit the app's
  own CSP, which blocks inline scripts.) Links marked `data-screen="<slug>"` post `{ type: 'al-mockup-navigate', screen }`
  to the app, which accepts it only from that iframe and only for a screen of the same document.

### 6.7 Rooms with chapters (2026-10-31)
**One room per discussion stage**, instead of group chats and discussions. A room is a group with `is_room = 1` and its
stage; its discussions are **chapters** (`server/core/rooms.ts`, `server/http/api-rooms.ts`, migration 17).

| Stage | Room | Lead (`group.synthesizerId`) | Members | Its document (kind) |
|---|---|---|---|---|
| 1 Define | **Product** | PM (ChatGPT) | Tech Lead (Claude) | spec |
| 2 Design | **Design** | Designer (Claude, the project's designer model) | PM | design, with mockups |
| 3 Plan | **Engineering** | Tech Lead (Claude, `ENGINEERING_TL_PROMPT`) | PM | tech (technical design) + roadmap steps |
| 4 Build | the CTO chat (unchanged) | | | |

- **Created on first use** (`GET /projects/:id/rooms`, and for every project at startup; idempotent, deduplicated per
  project). Models come from Settings › Defaults › Discussions (per provider), else the newest participant on that
  provider, else the provider's first listed model. Members stay editable per room (Room settings).
- **Migration (existing data):** per stage, the group already marked as the room wins; the first time, the most recently
  active group of the stage becomes the room (renamed). Other groups of the stage are **archived** (`archived_at`; kept,
  hidden from every list) and their documents move to the room. Ended discussions become closed chapters; a room keeps
  exactly one open chapter (extra open ones are closed). Nothing is deleted.
- **Chapters** (`discussions.chapter_state`): `open` (the current one; typing continues it) → `closing` (its lead is
  proposing a title) → `proposed` (waiting for the owner) → `closed`. A boundary is **only** an explicit owner action:
  **New topic** (composer, ⌥N; `POST /rooms/:id/new-topic`, a no-op on an empty chapter) or **Close chapter** (header;
  `POST /discussions/:id/close-chapter`, refused while empty or wrapping up). Nothing infers a topic change. A room's group
  refuses `POST /groups/:id/discussions`.
- **Title and summary:** closing runs one `chapter` turn for the lead whose only tool is the typed
  `chapter_summary {title, summary}` (offered on no other run; it records only while the chapter is `closing`). The owner
  then confirms (one click), edits (title ≤ 80, summary ≤ 1,200 characters) or skips
  (`POST /discussions/:id/chapter {title?, summary?, skip?}`); skipped or not proposed, the title is
  **"Chapter n · <day month>"** with no summary. The lead's prose is never read as a title.
- **What a new chapter's models see:** the briefing (project, room, chapter, knowledge, documents, roadmap outline) plus
  **"Earlier chapters in this room"**: each earlier chapter's number, title, date and confirmed summary — never their
  transcripts (`search_history` / `read_messages` reach them on request). **Claude:** sessions are per (discussion,
  participant), so each chapter starts a fresh native session with that catch-up, and confirming a chapter ends its
  sessions (`engine.endDiscussion`): sessions rotate at every boundary. **GPT** is stateless: each turn gets the briefing
  and the current chapter's bounded transcript only.
- **The room's document** is shared by all its chapters and recorded on the room (`groups.document_id`): the first
  document created in a room becomes its document (rooms that existed before got the one the old lookup chose: the
  oldest of the stage's kind, else the oldest); the owner can make another document of the room or project the room's
  document (`PUT /groups/:id/document`). `artifacts.forDiscussion` reads it, so a chapter continues the same spec, design
  or technical design and nothing guesses which document is "the spec".
- **Sections changed per version** are recorded with each version (`artifact_versions.sections`, `[{ path, change }]`):
  an agent's `edit_document` records the section it targeted (its exact path in the new version), an owner edit or
  restore the exact per-section comparison with the parent (a section's own text, heading to the next heading; no
  similarity matching). `GET /documents/:id` returns `changes` (each section changed since the approved version, with
  the versions that changed it) and message `documentEdits` carry the section paths, so Define's Spec view marks and
  scrolls to sections by exact path.
- **Guests:** the owner may @mention any participant of the project's other rooms (one per handle, in stage order;
  members always win a clash; `@all` means the members only). The guest answers in this room's current chapter, in its own
  session there, and the reply is recorded here; room membership does not change. Guests are never default recipients.
- **Wrap up** (the old Finish) applies to the current chapter: synthesis, review and approvals. It ends nothing.
- **Search** covers every chapter of every room (`GET /projects/:id/search`).
- **Technical design gate:** see docs/ORCHESTRATOR.md §2.2 (`needsTechDesign`, `tech` links, kind `tech`).

---

### 6.8 The Inbox and decision requests (2026-11-01)
**One list of what waits for the owner** (`GET /projects/:id/inbox`, `server/http/api-inbox.ts`): explicit item kinds,
each created by one recorded event and cleared by another — chapter titles to confirm, document and design versions to
approve, proposed knowledge, decision requests, the CTO's questions, Build agents waiting for input, merges awaiting the
owner, escalated or owner-paused tickets, failed agents not dismissed, and accounts used by the project's chats that are
not ready. Every item has a stage (or none: project-wide). The per-stage counts in the same response are the only source
of "n to you": the sidebar's stage statuses, the Inbox badge, the browser tab's count and Build's "Needs you" all read
them, so they cannot disagree. The client refetches on the events that can change an item (artifact, kb, room, agent,
ticket, cto, decision, provider status).

**Decision requests** (`server/core/decisions.ts`, migration 18 `decision_requests`): an agent calls
`request_decision { question, options: [{ label, consequence }] (2–6), recommended?, document_id?, section? }` instead
of writing "decisions needed" prose (the room notes say so: `DECISIONS_NOTE`). Validation is explicit (lengths, distinct
labels, the section must exist in the document's current version); the same open question is not stored twice (exact
text). **Linked requests (2026-11-01):** duplicates are never detected by comparing wording. Instead every turn note lists
the room's open requests (id, question, options, who asked and who asked the same; `decisionsTurnNote`), and
`request_decision { question, same_as }` links a new request to an open one of the project: it is stored with
`same_as` and status `linked` (migration 28), adds nothing to the Inbox (the open request's item lists `alsoAskedBy`),
and needs no options. Linking to an answered, dismissed or linked request is refused with the reason; asking twice
returns the existing link. The owner answers in the Inbox (`POST /decisions/:id/answer { option, note? }`): the answer is posted as an owner
message (`meta.decision`) into the asking chapter — or the room's current chapter if that one has closed — addressed to
the agent that asked (mentions in the text are ignored), and recorded as an approved knowledge item of kind decision
(evidence: that message), so later briefings include it. The owner answers once: the linked requests are answered with the
same option and knowledge item, and the answer message is addressed to every asker in that chapter (one message per
chapter when a linked request came from another room; `meta.decision.linked` lists them).
`POST /decisions/:id/dismiss` clears it without an answer, and its linked requests with it.
Event: `decision.updated`.

### 6.8a Single writer per document (2026-11-01)
Why: agents answering one owner message in parallel both wrote the same document (different sections, so the section-hash
check passed), then rewrote each other's text. Now each document has exactly one writer.
- **The writer** is the lead of the document's room: `group.synthesizerId`, which must be an active member of that group
  (`server/core/writer.ts`). Define → PM, Design → Designer, Engineering → Tech Lead. The first participant added to a
  group becomes its lead unless one is set. A document with no room, or a room without a valid lead, has **no writer**:
  every agent edit is refused with that reason and only the owner edits it.
- **Enforced in the tools** (`server/core/tools.ts`), not only in prompts: `edit_document`, `create_document`,
  `accept_proposal` and `reject_proposal` refuse anyone but the writer, naming the writer and pointing to `propose_edit`.
  Other members, guests and agents of other rooms are non-writers. Owner edits (`ownerEdit`) are unaffected.
- **Everyone else proposes** with `propose_edit` (section path + `base_hash` from `read_document`, the full new section,
  a rationale). It is stored in `artifact_proposals` as `pending`; the document is unchanged.
- **The writer decides.** Its turn note (`documentTurnNote`, every turn) lists the pending proposals on its document, oldest
  first, in full (id, proposer, section, whether the section is still current, rationale, text) inside an
  `<untrusted kind="proposals">` block. `accept_proposal` applies one as a new draft version attributed to the writer's
  run, the note crediting the proposer; `reject_proposal` needs a reason. The owner can accept (optionally edited) or
  reject (optional `reason`) in the document pane (`POST /proposals/:id/accept|reject`); the version is then the owner's.
- **Stale means re-propose.** Accepting checks the section's hash against the proposal's base; if it changed, nothing is
  merged, the proposal becomes `stale` (409 for the owner; an explanatory tool result for the writer).
- **Proposers learn the outcome** from one explicit record: their turn note lists their five most recent proposals with
  status (pending, accepted as vN, rejected by whom with the reason, stale). `resolved_by` / `resolution_note` (migration 27) store it.
- **No approval status in the text (2026-11-01).** The standing instructions tell every agent never to write approval
  status into a document's text ("the document as a whole is not yet approved") and `propose_knowledge` says the same for
  knowledge: the app shows each version's status, and such sentences go stale at approval. This is an instruction only;
  the app never post-processes document or knowledge text.

### 6.8b Single writer for the roadmap (2026-11-01)
Why: in the second demo PM and Tech Lead each built a whole roadmap in parallel (two "MVP" phases, 30 steps). Now the
roadmap has the same single writer per room as the document (`server/core/roadmapProposals.ts`, `roadmapTools.ts`).
- **Who writes:** in each room, its lead (`roomWriter`, §6.8a): Product → PM (creates and shapes the roadmap), Design →
  Designer (marks items designed, links the design), Engineering → Tech Lead (steps, dependencies, `needs_tech_design`,
  tech links). The rule is the same in every room; what a lead may do to an item is still the roadmap contract's
  (docs/ORCHESTRATOR.md §2.2: model-editable statuses, gates, deletes). A room without a valid lead has no roadmap writer.
- **Enforced in the tools:** `roadmap_add_item`, `roadmap_update_item`, `roadmap_move_item`, `roadmap_set_status`,
  `roadmap_link` and `roadmap_delete_item` refuse anyone but the room's lead (members, guests), naming the lead and
  pointing to `roadmap_propose`. `roadmap_read` is open to all. The owner's API and the orchestrator are unaffected.
- **Everyone else proposes one call:** `roadmap_propose { tool, arguments, rationale }` — the write tool's name and its
  arguments exactly as that tool takes them. It is stored in `roadmap_proposals` (migration 28) as `pending`; ids the
  call names must exist in the project; nothing changes on the roadmap. The proposal is the structured call itself, so
  nothing is parsed from text.
- **The lead decides.** Its turn note lists the room's pending roadmap proposals, oldest first (id, proposer, the call as
  JSON, rationale) inside `<untrusted kind="roadmap-proposals">`. `roadmap_accept_proposal` runs the call through the same
  code as the tool (`roadmapApplier`) as the lead's run, its reason crediting the proposer ("… (proposed by Tech Lead,
  rmp_…)"); if the roadmap refuses it (e.g. the item is no longer editable) the proposal stays pending and the lead gets
  the refusal. `roadmap_reject_proposal` needs a reason. The owner can do either (`GET /projects/:id/roadmap/proposals
  ?status=`, `POST /roadmap/proposals/:id/accept`, `POST /roadmap/proposals/:id/reject {reason?}`); an accepted call is
  then the owner's.
- **Proposers learn the outcome** from their turn note (their five most recent roadmap proposals: pending, accepted by
  whom with the result, rejected by whom with the reason).
- Labels: "Proposed roadmap change: add step Render cells under Planner grid", "Accepted roadmap proposal from Tech Lead:
  update feature Units · dependencies" (built from the proposed call's own label).

## 7. Routing and discussion control

**Recipients:**
- `@Name` in an owner message addresses that participant. `@all` addresses everyone.
- With no mention, a per-group rule applies: *last addressed* (default), *a fixed participant*, or *everyone*.
- The composer always shows the resolved recipient chip before sending.

**Agent-to-agent:**
- A mention in an agent message, outside code or quotes, creates a **routed request** linked by `cause_id` and `root_id`.
- Only explicit @mentions route. An answer without a mention starts no further turn, and the models' rules tell them to @mention whoever should respond.
- **Owner recipients:** a message that starts with @mentions goes to exactly those participants; otherwise every mention in it counts. With no mention, the group's routing rule applies.

**Modes:** a run is permitted only if the discussion mode and the root's budget ledger allow it. The scheduler checks before every launch, so prompts cannot extend a limit.

| Mode | Owner-addressed | Agent → agent |
|---|---|---|
| Manual (default) | runs | **not launched.** Shown as a "Claude asked GPT — send?" chip. |
| Bounded Auto | runs | launched while `launches < limit` (default 4 per root message) |
| Until Settled | runs | launched until every agent signals `[settled]` or one signals `[needs-owner]`, the hard ceiling (default 12) is hit, or the owner intervenes. There is no similarity heuristic. |

- One run per participant at a time. Different participants may run in parallel.
- **Several agents addressed by one owner message reply one after another (2026-11-01).** Fixed order (`replyOrder`):
  the room's lead (the writer) first, then the other members by participant position, then guests in the room's guest
  order — whatever order the mentions were typed in. Each run records the run it follows (`runs.after_run_id`,
  migration 28) and the scheduler starts it only once that run has ended (done, failed or stopped), so a reviewer's turn
  reads the author's reply and work. This is the only behaviour; none of the modes (manual, bounded auto, until settled)
  asks for parallel replies, so there is no setting for it. A mentioned agent that already has a reply queued for the same
  owner message gets no second run (and no "send?" chip) when an earlier reply @mentions it; its queued turn reads that
  message.
- **Stop:**
  1. Cancel queued runs.
  2. Interrupt running ones (Claude control request, GPT fetch abort).
  3. Bump the discussion epoch, so late events are discarded.
  4. Keep partial text, marked "stopped".
- **Wrap Up** (`/wrap` or the button only; there is no phrase detection):
  1. The discussion enters `wrapping`. No new agent-to-agent launches.
  2. Running turns finish.
  3. Exactly one synthesis run from the designated synthesizer (default: the first participant). It produces Conclusions / Disagreements / Open questions / Proposed decisions / Proposed artifact changes / Next steps.
  4. Mentions inside the synthesis are not routed.
- Optional per-turn approval mode: every automatic launch waits for a click.

---

## 8. Artifacts
- Markdown documents scoped to a project or a discussion. Versions are immutable rows.
- **One living document per discussion, one writer** (§6.8a). The models' rules say to write specs, plans and designs into it and to give only a short summary in the chat. Only the room's lead creates and edits it (`create_document`, `edit_document`); everyone else uses `propose_edit`, and the writer (or the owner) accepts or rejects. Every turn note states whether the document exists, its version and its writer. Edits and accepted proposals apply as new draft versions, tagged with the run that wrote them, and each agent message lists the versions its run wrote. The owner approves versions.
- Owner edits create new versions directly.
- Versions are marked `draft` or `approved`. Briefings use the latest approved version, and the latest draft is offered via tools.
- Export as `.md`. Links back to the conversation are stored as `[^m142]` footnotes that resolve to message permalinks.

## 9. Sources and repos
- **Upload:** the original is stored at `data/sources/<sha256>`. Text is extracted per page (PDF) or per heading (DOCX/MD), chunked, and indexed with FTS5. Nothing is ever sent to a hosted service.
- **Repos:** `git clone` into `data/repos/<id>` from a GitHub URL or a local path. Sync is a fetch plus a fast-forward of a detached checkout, recording the SHA. The app never pushes. Model access is read-only (§4.2, §6.3), and every answer is stamped with the SHA.
- All retrieved text is wrapped as **untrusted data**. Instructions say it cannot change permissions or the owner's intent. The tool layer enforces read-only access regardless of what the text says.

## 9a. Run the product (2026-11-01)
The owner clicks **Run** and sees the product being built, working, without copying git commands (like Conductor's Run
panel); the same works for a ticket's change while reviewing it. Code: `server/run/` (config, runner, tools),
`server/http/api-run.ts`; migration 23 (`run_configs`, `run_config_log`, `run_config_proposals`, `product_runs`,
`run_checkouts`); tests `test/run.test.ts` with a tiny HTTP product in `test/fixtures/run-app/`.

**Nothing is guessed.** The app never reads package.json, scans ports or probes an address to decide how to run a
project. The run configuration is set by the owner, or proposed by an agent through `propose_run_config` and accepted by
the owner.

**Run configuration** (per project; `PUT /projects/:id/run/config`; every change is logged with before/after and its
source; env values are masked as `•••` in the log and in each run's record):

| Field | Rule |
|---|---|
| `command` | argv list, the program first (looked up on PATH unless it contains `/`, then relative to cwd). A string is split by one rule: on runs of spaces/tabs, no quoting; a string containing a quote, backtick, `$`, backslash, `\|`, `&`, `;`, `<`, `>`, parentheses, braces, `*`, `?`, `!`, `~`, `#` or a line break is refused (use the list). No shell ever runs. |
| `cwd` | optional folder relative to the repository (no absolute paths, no `..`); at start it must exist in the commit and stay inside the checkout after symlinks |
| `env` | explicit `NAME: value` pairs (≤ 50). The product's environment is exactly these plus `PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG, LC_ALL, LC_CTYPE, TZ, TERM` from the app — never the app's provider tokens or API keys |
| `url` | the address to open (http/https); shown, never probed |
| `setup` | optional argv run before start when the checkout's commit, or the setup/cwd/env, changed since setup last passed (or when the owner asks: `forceSetup`); bounded by `setupTimeoutSec` (default 600) |
| `healthUrl` | optional, loopback only: the run is `running` only once a GET answers 2xx (redirects not followed) within `healthTimeoutSec` (default 60); otherwise it fails and is stopped |

**Targets and checkouts.** `main` runs the tip of the project's base branch in the app's clone (where merges land);
`ticket:<id>` runs that ticket's output commit (the current one by the Changes view's rule, or an explicit `commit` that
must be one of its outputs). Each target has its own detached worktree of the clone under
`<dataDir>/run/<projectId>/<main | ticket-<id>>`, moved to the commit with `checkout --force --detach` + `clean -fd`
(installed, ignored dependencies are kept). The checkout records the repository it was made from (`run_checkouts.repo_id`):
when the project's repository is switched (or the field is empty, from before it was recorded) the next start removes
it through its own repository and makes it again from the current clone, so setup runs again. "Remove this checkout"
(`POST …/run/checkout/remove`) removes it the same way. Never a worker's worktree, never the clone's own working tree. Main and a
ticket may run at the same time; they share the configuration, so a product that needs a fixed port cannot run twice.

**Process and states.** The app spawns the command without a shell, in its own process group; at most one run per
target per project. States: `idle` (never ran) → `setting_up` (checkout, then setup when needed) → `starting` (spawned;
with a `healthUrl`, until it answers) → `running` (the process is alive) → `stopped` (by the owner, the app's shutdown,
or it exited by itself with code 0) | `failed` (setup failed or timed out, the program could not start, a non-zero exit
or a signal nobody sent, the health check did not pass, or the app stopped while the run was active — recorded at the
next start with the pid, which the app never kills because it cannot prove the process is still its own). Stop =
SIGTERM to the group, SIGKILL after 5 s; when the main process exits, anything left in its group is killed. Every run is
stopped on app shutdown. Output: each line (stdout, stderr, and the app's own `system` lines; a `system` line that
reports the run failing — "Failed …", a health check that did not pass — carries `failure: true`, written to the file
with the stream token `system-failure`) goes to a ring buffer of
the last 5,000 lines and to the run's log file (`<dataDir>/run/<projectId>/logs/`, capped at 20 MB), and is streamed as
`product_run.log` events (batched); state changes are `product_run.updated`, configuration changes `run_config.updated`.

**API** (token and Origin checks like every route): `GET /projects/:id/run` (config, open proposals, every target's
status), `GET|PUT|DELETE /projects/:id/run/config`, `GET /projects/:id/run/proposals`,
`POST /projects/:id/run/start|stop|restart { target, commit?, forceSetup? }`,
`GET /projects/:id/run/logs?target=&after=&limit=`, `POST /projects/:id/run/checkout/remove { target }`.

**Proposals.** `propose_run_config { command, cwd?, env?, url?, setup?, health_url?, health_timeout_sec?,
setup_timeout_sec?, reason }` is offered to the Engineering room's agents (refused in other rooms) and to the CTO. It
validates like the API and stores a proposal; one waits at a time. The owner decides through the existing mechanisms: a
decision request in the Inbox (room agents) or a CTO question, each with exactly two options, "Use this run
configuration" and "Don't use it", with the proposal attached to the Inbox item (`runProposal`). Only the first option
applies it (logged with source `proposal`); the other option, a dismissal, or a free-text answer without the option
rejects it.

**Security.** This runs the owner's own project code on the owner's machine, unsandboxed (it needs its network and
toolchain) — that is the point, and why only the owner can set or accept a configuration. The safeguards: no shell and
no interpolation of any string; a scrubbed environment (above); the health check only reaches loopback; checkouts and
logs live in the app's data folder; agents can only propose. A ticket's run executes code a worker wrote: the owner
should look at the change before running it.

## 10. Security
- Binds to `127.0.0.1` only. Host and Origin checks guard against DNS rebinding and CSRF. A per-launch random token is required on the API and SSE. Strict CSP.
- The MCP endpoint uses per-session bearer tokens and only works while that session is alive.
- Credentials live in the Keychain and never reach the browser or the logs. Child-process environments are scrubbed.
- **Codex for agents: the app's own Codex profile (2026-11-02).** Every Codex process the app starts (workers, reviewers
  including the security reviewer, and the usage/limits reader) runs with `CODEX_HOME=<dataDir>/codex`, a folder the app
  owns (0700) — never the owner's `~/.codex`, which the app does not read or copy (not `config.toml`, not `auth.json`).
  On every start the app writes that folder's `config.toml` (`server/orchestrator/codexProfile.ts`,
  `CODEX_PROFILE_CONFIG`): no MCP servers; features `apps`, `plugins`, `remote_plugin`, `plugin_sharing`, the browser and
  in-app browser, `computer_use`, `hooks`, `skill_mcp_dependency_install`, `tool_suggest` and `memories` off;
  `approval_policy = "never"`, `sandbox_mode = "read-only"`; the sign-in stored in that folder
  (`cli_auth_credentials_store = "file"`), not in the keychain. The sandbox, approval policy, model and effort are still
  passed explicitly with every thread and turn. The app checks the `codexHome` the app-server reports at `initialize`
  and refuses any other profile before a thread starts. Before that change, Codex agents loaded the owner's own MCP
  servers (e.g. `node_repl`, unsandboxed JavaScript), plugins, computer use and browser.
  - **Sign-in.** The profile has its own sign-in. Its state comes from `codex login status` against that `CODEX_HOME`,
    by exit code and the CLI's exact line: exit 0 + `Logged in using ChatGPT` → signed in; exit 0 + any other line →
    signed in without a ChatGPT plan (refused); exit 1 + `Not logged in` → not signed in; the binary missing → Codex not
    installed; anything else → could not check (with the CLI's output). Settings › Accounts › **Codex for agents** shows
    the state; **Sign in with ChatGPT** runs `codex login` for that profile (the CLI opens the browser; its output with the
    sign-in link is shown until it ends; stopped after 10 minutes; **Cancel** stops it); **Sign out** runs `codex logout`
    there. API: `GET /api/codex-agents`, `POST|DELETE /api/codex-agents/login`, `POST /api/codex-agents/logout`.
  - **Not signed in → Codex agents do not start.** The supervisor checks the state before every Codex agent; anything but
    signed in is a `SpawnRefused('codex_signed_out')` with the reason (the CTO's `worker_spawn` gets `codex_signed_out`; a
    worker restart pauses its ticket; a review fails with the reason). There is no fallback to the owner's profile. The
    project's Inbox gets an `account` item ("Codex for agents isn't ready", Settings › Accounts) while the profile is not
    signed in and the project uses Codex (a GPT reviewer is selected, or a Codex agent was refused since the app started).
  - Usage › ChatGPT limits and the Codex model list are read through the same profile, so they need that sign-in too.
    Each data folder has its own profile (a demo data folder needs its own sign-in).
- **Run the product** (§9a) runs the owner's own code unsandboxed, by the owner's explicit configuration only: no shell, a scrubbed environment without the app's keys or tokens, loopback-only health checks.
- No telemetry. Data lives in `~/Library/Application Support/AssemblyLine` (configurable). Backup means exporting the SQLite DB plus the source files.

## 11. Usage accounting
Each run records:
- the model requested and the model reported;
- measured token counts;
- provider-reported limits (Claude utilization %, GPT 429 state).

The UI labels each value as **measured**, **provider-reported** or **estimated**. It never claims a remaining quota it does not know.

## 12. Major risks
| Risk | Mitigation |
|---|---|
| SIWC is in preview and its rules may change | Isolated adapter, live contract test, clear error states |
| GPT statelessness raises per-turn tokens | Bounded transcript plus checkpoints, stable-prefix ordering, tools instead of bulk context |
| Plus usage limits on top GPT models | Model picker shows the live list; lighter models for chatty turns; caps on automatic turns |
| Claude CLI flags change quickly | Flags centralized; startup self-check of `system/init` (tools, mcp_servers, model); contract tests |
| Prompt injection via sources or repos | Untrusted framing, plus enforcement in the tool layer rather than in prompts |
| Model claims "settled" while wrong | The owner approves KB items and artifacts; disagreements are preserved as their own items |

---

## 13. Implementation notes and known limitations (2026-10-29)
- **Briefing timing.** Claude receives the project briefing when its session starts. Knowledge approved later in the same discussion reaches it through the tools (`list_knowledge`), not a re-sent briefing. GPT is stateless and gets the current briefing on every turn.
- **Session restarts.** A Claude session restarts (with a catch-up of the discussion) when a participant's model, effort, instructions or connected repo commit changes. The chat shows a notice when this happens.
- **History search** covers past discussions in the project and excludes the current discussion by default. The current discussion is already in context.
- **GPT usage.** OpenAI exposes no rate-limit headers on the Sign in with ChatGPT route. The app shows measured tokens and usage-limit errors only.
- **Claude's repo access** is limited to the clone directory, with Read/Grep/Glob only. Claude can read `.git/` metadata there, which holds no credentials because none are stored.
- **Not yet built:** OpenRouter provider, Codex fallback adapter, semantic (embedding) retrieval, OCR for scanned PDFs, a desktop wrapper. All are optional and off by default when added.
