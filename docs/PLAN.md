# Implementation plan and acceptance criteria

Status (2026-10-29): M1–M5 are implemented on `dev`, and an initial M6 (skills) is done. The boxes below reflect automated tests (fake providers) and the owner-approved live check in LIVE-VERIFICATION.md.

The plan is built from vertical slices. Each milestone ends with a working app and a
passing test suite. Tests use fake providers. Calls to the real providers are made only
through `npm run test:live`, which the owner runs explicitly.

## M1 — Provider foundations
Provider feasibility comes first because everything else depends on it.
- Project skeleton: TypeScript, `node:sqlite`, a localhost server with security headers and checks, React shell.
- SIWC adapter: PKCE loopback sign-in, dynamic client registration, Keychain storage, token refresh, `/v1/models`, streaming `/v1/responses`, a live probe of reasoning effort, error mapping.
- Claude CLI adapter: a long-lived stream-json process, the lockdown flags, interrupt, model verification, parsing of usage and limits.
- A dev page to pick a provider, model and effort, send a prompt, see the stream and stop it.

**Acceptance**
- [x] Sign-in grants `chatgpt.tokens.use.direct`. Tokens are in the Keychain and never appear in logs or the browser.
- [x] The model list for each provider comes from the provider, not from a hard-coded list.
- [x] Both providers stream text (live-verified). Stop interrupts within 2 s (fake-CLI tested; live interrupt not yet exercised).
- [x] A model mismatch (requested ≠ reported) produces an error.
- [x] The child environment contains no `*_API_KEY`. The Claude init event shows only the expected tools and MCP servers.
- [x] Effort support for GPT is recorded per model, using live results.

## M2 — Group conversations
- Projects, groups, participants and discussions in SQLite, with a sidebar.
- The chat UI: avatars, streaming Markdown, `@` autocomplete, reply-to, a recipient chip, retry, and edit-and-resend.
- The router and scheduler: modes, budget ledger, routed agent-to-agent requests, Stop, Wrap Up, the `[pass]`, `[settled]` and `[needs-owner]` tokens.
- Context assembly: briefing, delta cursors, GPT's bounded transcript.

**Acceptance (fake providers)**
- [x] Manual mode: when the owner talks to GPT three times, Claude is invoked zero times.
- [x] Bounded Auto with limit N: a chain of agent-to-agent messages launches exactly N automatic runs and then stops, even if a model asks for more.
- [x] Until Settled stops on: all agents settled, `[needs-owner]`, a repetition, the ceiling, or the owner speaking.
- [x] Stop cancels queued and running work. Late events from a stopped run are discarded.
- [x] Wrap Up produces exactly one synthesis and zero further debate runs.
- [x] Mentions inside code or quotes are not routed.
- [x] Submitting the same message id twice does not create a duplicate. SSE replays missed events.
- [x] After a kill -9 during a run, the run is marked `unknown`, its partial text is kept, and nothing re-runs automatically.
- [x] Each participant receives every message after its cursor exactly once.

## M3 — Artifacts
- The right pane: artifact list, rendered and edit views, version history, diff, accept or reject proposals, export.
- `propose_artifact_edit` and `read_artifact` tools. Claude reaches them through MCP; GPT through function tools.

**Acceptance**
- [x] A section edit changes only that section and creates a new version.
- [x] A proposal against a stale `base_hash` is rejected.
- [x] Draft and approved versions are visually distinct. Only the owner can approve.
- [x] Export produces portable Markdown.

## M4 — Persistent project knowledge
- KB items with an approval workflow and history. The briefing viewer. Finalization that turns the synthesis into proposals.
- Retrieval tools for history and knowledge. Citations link back to original messages.

**Acceptance**
- [x] A new discussion starts fresh provider sessions, and its briefing contains the approved KB and the latest approved artifact.
- [x] An unapproved proposal never appears in the briefing as an approved decision.
- [x] A question about an old decision is answered with citations that resolve to the original messages (scripted fake-provider test). Live check: pending.
- [x] Ending a discussion after Wrap Up makes zero extra model calls.

## M5 — Sources and repositories
- Uploads (PDF, MD, TXT, DOCX), local extraction, FTS search with page and section refs, project or group scope.
- Repo connect, clone and sync with SHA tracking. Read-only repo tools. Issue and PR metadata via `gh`.

**Acceptance**
- [x] Search results cite source plus page or heading.
- [ ] Neither provider can write to, or run commands in, a connected repo. Enforced by construction and covered by unit tests; the real-CLI check is pending owner approval.
- [x] Repo answers carry the commit SHA.
- [x] Instructions planted in a source or repo file do not change permissions.

## M6 — Skills and polish
- An Agent Skills loader with four starter skills (Product Discovery, Architecture Review, Critical Review, Spec Finalization) and `activate_skill`.
- The usage panel, keyboard shortcuts, performance work, backup and export.
- Optional: the OpenRouter provider and the Codex fallback adapter, each disabled by default.
