# Assembly Line v2 — Architecture

An open-source, local-first, zero-telemetry AI software studio for solo founders and developers: go from a raw idea to verified, reviewed, and merged GitHub PRs with multi-provider model collaboration and an honestly scoped context engine (full control over API-key loops, handoff control over agent CLIs).

---

## 0. Setting up a checkout

`npm install` runs `scripts/link-chassis.mjs` (the `postinstall` script), which links `@chassis/chat` into `node_modules` from `$CHASSIS_ROOT`, by default `~/Developer/chassis`. The install fails with a message when that checkout is missing. Because the link is made per checkout, a new git worktree needs `npm run postinstall` (or `npm ci`) of its own.

---

## 1. MIT Axiomatic Design Matrix (Strictly Lower-Triangular)

Every module owns **one** Functional Requirement (FR) and depends **only** on layers below it. Automated tests (`test/axiomatic.test.ts`) verify that no upward or circular imports exist.

| Layer | Module (`#alias`) | Functional Requirement (FR) | Allowed Dependencies |
|---|---|---|---|
| **L0** | `packages/shared` (`#shared`) | Domain types, Zod contracts, TigerStyle assertions (`assert`, `assertRange`), shared constants | *(none)* |
| **L1** | `packages/store` (`#store`) | Local SQLite (`node:sqlite` WAL) persistence, FTS5 search, actor-aware schema (`human:<id>` / `agent:<id>`), local observability events | `#shared` |
| **L2** | `packages/git` (`#git`) | Real git repo operations, per-task worktrees, GitHub CLI (`gh`) PR/CI/Issue integration, repo-synced `.assembly-line/` Blueprint Markdown | `#shared` |
| **L3** | `packages/runtime` (`#runtime`) | Dual-tier `AgentRuntime`: **Tier 1** Owned-Loop (`@mariozechner/pi-ai`), **Tier 2** Managed CLI via ACP (`@agentclientprotocol/sdk` for Claude Code, Codex, Antigravity/Gemini, OpenCode), and `FakeRuntime`. A turn can be stopped with an `AbortSignal` | `#shared` |
| **L4** | `packages/context` (`#context`) | **4-Layer Context Engine:** `ContextVault` (`context-mode` output isolator), `ContextLedger` (`/context` grid breakdown), `EpochPruner` (cache-aware pruning, Tier 1 only), `HandoffCompiler` ("Compile, Don't Compact" deterministic rotation, both tiers). See section 3 | `#shared`, `#store` |
| **L5** | `packages/blueprint` (`#blueprint`) | The one writer of Blueprint content: each change is one unit of work over SQLite and `.assembly-line/` (a durable file outbox, replayed at start, before Import and on Retry; events after commit; one document per physical file; a file is only written over when SQLite has its text) | `#shared`, `#store`, `#git` |
| **L6** | `packages/studio` (`#studio`) | Initiative-scoped multi-role threads and side chats; the **Scope → Architecture → Cross-family Second Opinion** pipeline (one explicit model call per step, each of which can be stopped); living Blueprint docs & sandboxed HTML Mockups. | `#shared`, `#store`, `#git`, `#runtime`, `#context`, `#blueprint` |
| **L7** | `packages/build` (`#build`) | Adaptive-rigor tracks (`quick` / `feature` / `full`), manual task execution with an Orchestrator overview that warns about file overlaps between active tasks (no autonomous queue yet), Verification Runner (shell and HTTP checks, plus an optional headless Playwright check), Cross-Model Simplicity & TigerStyle Safety Review, **Diffmap** visual PR walkthroughs, Sacred Inbox | `#shared`, `#store`, `#git`, `#runtime`, `#context`, `#blueprint` |
| **L8** | `apps/server` | Thin Hono HTTP API, WebSocket event broadcaster, local MCP endpoint for ACP agents, sandboxed `/mockup-frame/:ticket` CSP route, CLI launcher | `#shared`, `#store`, `#git`, `#runtime`, `#context`, `#blueprint`, `#studio`, `#build` |
| **L9** | `apps/web` | Responsive React 19 + Tailwind v4 + Base UI studio (`Inbox · Studio · Plan · Build · Blueprint`), `/context` Grid Inspector, Visual Diffmap PR Viewer, Mockup Board, Local Observability | `#shared` (types only) |

---

## 2. Five-Space Information Architecture

1. **Inbox (Sacred)** — Only three item types ever interrupt you: **Decisions** (unresolved product/architecture forks), **Sign-offs** (Spec/Design/PR approvals), and **Blockers** (unrecoverable failures or rate limits). Never bookkeeping noise.
2. **Studio** — Initiative-scoped multi-model threads (PM + Architect + Designer) side-by-side with that initiative's living Spec, HTML Mockups, and Tech Plan. Its pipeline is **Scope Brief → Architecture → Second Opinion** (a challenger from another model family when one is configured; a same-family or simulated one is labelled as not a cross-family gate). A running reply or draft has a **Stop** button; a stopped call stores nothing.
3. **Plan** — Clean 2-level hierarchy (**Initiatives → Tasks**) with adaptive rigor (`quick`, `feature`, `full`), dependency graph, and GitHub Issue/PR links.
4. **Build** — Active Orchestrator & Workers, GitHub PRs with **Visual Diffmap** walkthroughs (Mermaid diagram + linked diff hunks), optional headless Playwright verification (needs `playwright` installed; reports a skip otherwise), and clickable **`/context` Grid Inspectors**.
5. **Blueprint** — Project source of truth (Approved Specs, Design Mockups, Architecture Docs, Decision Log), stored in SQLite **and** synced as readable Markdown under `<repo>/.assembly-line/`.

---

## 3. Core Engineering Principles

- **Intent First:** Studio probes intent and asks the founder about open decisions (the Inbox) before a plan is approved.
- **Compile, Don't Compact:** Never rely on lossy prose auto-compaction. Keep raw tool output out of the window via `ContextVault` and rotate at a configurable threshold using a deterministic DB-compiled State Brief.
- **Honest context scope:**
  - **Tier 1 (`pi-ai`, API keys):** Assembly Line owns the loop, so the ledger records each item it sends, and items can be pinned, pruned to vault pointers, or batch-pruned (superseded file reads, stale tool outputs).
  - **Tier 2 (ACP CLIs):** the CLI owns its window. The ledger is an estimate (about 3.8 characters per token) over the items Assembly Line records for the session, such as system policy, briefs and replies; it does not measure the CLI's own context window, file reads, tool output or memory. Surgical pruning is not offered; a Fresh Handoff compiles a brief and starts a new CLI session.
- **TigerStyle Invariants:** Explicit bounds on queues, retries, and context; fail-fast assertions on positive & negative space; small, explicit functions; scrubbed child environments.
- **Single-window browser drafts:** unsent message text, attachments and review comments are kept in the browser's own storage (localStorage and IndexedDB). They are not synced between browsers or machines; uploaded files are kept by the server until a message takes them or they expire.
- **Zero Telemetry, Local Observability:** Every token, rework cycle, reviewer catch, and handoff is recorded locally in SQLite (`obs_events`) for your own tuning—never sent anywhere.

---

## 4. App preview

A preview runs a project's app from a task's worktree: the configured command is started without a shell, as a child of a small supervisor process that leads a process group of its own. The preview is running once a process of that group itself listens on the preview's port. When a preview ends (it is stopped, its command exits, a run or merge takes the worktree, the task or project is deleted, or the server ends in any way, SIGKILL included), the supervisor ends **every process of that group**: SIGTERM, up to 5 s of grace, then SIGKILL. The command and all its helpers must therefore stay in that process group; a process that moves to a group or session of its own (a daemon) is not ended with the preview, and a listener it opens does not count as the app's. The server itself is not detached from its terminal: closing the terminal ends it (SIGHUP, unless it was started with `nohup` or the like), and its previews with it.
