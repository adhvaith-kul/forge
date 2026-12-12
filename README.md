# Forge

Forge is an open-source, local-first studio for coordinating AI agents across software planning, design, coding, and review. You describe a feature, approve the plan, start its tasks, and decide what gets merged.

## Why we built it

A decision made in planning can get lost by the time a coding agent starts work. Repeating the entire conversation and every test log uses more input tokens. Forge keeps approved requirements available, lets you preview what a fresh agent session will receive, and makes long outputs searchable on demand. Smaller prompts can lower input costs when using a metered API. Supported coding CLIs can also use your existing provider login when your plan includes CLI access.

Our course project asks whether agents can work with less context and fewer tokens while still producing changes that pass the right tests.

## Try the demo

Requires **Node.js 22.18+** and **Git**. Dependencies install from public npm.

```sh
npm install
npm run build:web
npm run dev:demo
```

Open [http://127.0.0.1:4317/](http://127.0.0.1:4317/). Demo mode uses a separate local database and deterministic model responses. The sample repositories, diffs, and test commands are real. No model API key or subscription is required for the demo.

| Project | What to show |
| --- | --- |
| **PulseMetrics** | Open the approved funnel analytics spec, then go to Build and step through the Diffmap. The walkthrough links each explanation to changed lines. |
| **RelayHooks** | Open the blocked retry task and inspect the failing test. Find the saved log in the vault and preview the handoff brief for a fresh session. |

To work on your own repository, run `npm start` after building the web app. Configure a supported coding CLI or API key for your project's roles. Install and authenticate the GitHub CLI (`gh`) if you want GitHub pull request and CI integration.

## From a feature request to reviewed code

Suppose you ask Forge to stop users from saving tasks with blank titles.

1. **Define success in Studio.** The Product Lead helps clarify the rule. Empty titles and titles made only of spaces should fail. “Buy milk” should pass. The Designer can draft a mockup when the change affects the interface.
2. **Approve the plan.** The Architect proposes an approach. A second-opinion agent can challenge it, using a different model family when available. Your approval creates tasks and makes approved requirements available in the Blueprint.
3. **Start a task in Build.** Forge launches one coding worker for that task in its own Git worktree, a separate working folder for its branch. You can start multiple tasks independently. The Build Orchestrator coordinates each run and flags overlapping files.
4. **Check and review the result.** Forge runs configured checks. The Code Reviewer examines the diff, and Diffmap links its walkthrough to changed lines. You can request changes or authorize the merge. The Inbox surfaces decisions, blockers, and sign-offs that need your attention.

## How Forge manages context

Context is the information a model can use on its current turn. Forge gives you four ways to control what carries forward.

| Feature | What it does |
| --- | --- |
| **Blueprint** | Keeps approved specs, design notes, and decisions in SQLite and syncs them to readable files under `.assembly-line/` in the repository. |
| **Context ledger** | The `/context` view shows what Forge recorded for a session. You can inspect the entries and pin an important rule. |
| **Vault** | Stores long tool outputs and sends the agent a preview and a reference. With `context_query`, the agent can search a specific log or fetch a range of lines. It can also search across vault entries it has access to. |
| **Handoff compiler** | Prepares a brief for a fresh session from saved project state, approved document references, pinned items, and vault references. Forge assembles the brief directly from stored data without a separate model call. |

Studio budgets about **70% of the model window** for instructions and chat history, leaving room for tool results and a reply. It keeps the current question and recent messages that fit. When Forge controls the API loop, it can also replace superseded file reads or stale output with vault references so the full text does not need to be sent again.

| Runtime | What Forge controls |
| --- | --- |
| **Model APIs via `pi-ai`** | Forge assembles the request, supplies tool definitions, executes requested tools, and can prune individual context items. Supports Anthropic, OpenAI, Google, and OpenRouter. |
| **Coding CLIs via Agent Client Protocol (ACP)** | Forge passes instructions and handoffs to Claude Code, Codex, Antigravity / Gemini CLI, or OpenCode. Forge can expose project tools through a local MCP server. The CLI manages its own internal history. The ledger estimates the part Forge records using roughly 3.8 characters per token. |

Available tools depend on the role. They can search the Blueprint or vault, read and edit worktree files, run checks, ask for a decision, or follow up on GitHub pull requests and CI.

## How Forge compares

| Product | Approach |
| --- | --- |
| **Conductor** | Runs agents in isolated workspaces and shares task details through chat, attachments, and workspace files. [Conductor workflow](https://www.conductor.build/docs/concepts/workflow) |
| **Factory Droid** | Offers configurable conversation compaction and hooks for loading project instructions. [Droid settings](https://docs.factory.com/droid-cli/settings) · [Factory hooks](https://docs.factory.com/harness/hooks) |
| **Forge** | Connects approved project decisions to a visible handoff. You can pin an exact requirement, preview the next session's brief, and let the agent pull supporting lines from a stored log. |

## What we measured

On one fixed chat with three source files and a question, full history contained **8,875 estimated input tokens**. Applying Forge's chat budget for an assumed 8,192-token window reduced the input to **2,937 estimated tokens**, about **67% fewer**. The oldest file dropped out. The question and its relevant source file remained.

Separately, **26 of 26 selected tests passed** across prompt budgeting, context handling, and access to saved vault output. The prompt experiment measured input size on one example. Cost per correct change is still an open question. A follow-up would run matched coding tasks with the same model and acceptance tests, then compare pass rates, retries, and total cost per passing change.

```sh
node --test test/context.test.ts test/prompt-budget.test.ts test/vault-scope.test.ts
```

## Architecture and development

The browser uses **React and TypeScript**. A local **Node.js and Hono** server sends live updates over **WebSockets**. **SQLite** stores project state and indexes saved output for full-text search. **Git worktrees** isolate tasks, and **GitHub CLI** connects pull requests and CI. Verification supports shell and HTTP checks, plus an optional Playwright check for local previews. The browser check reports a skip when Playwright is unavailable.

Project state and usage records stay local. Hosted models receive the content sent in their requests. Unsent attachment drafts stay in the browser that created them.

```sh
npm test
npm run typecheck
npm run build:web
```

For implementation details, see [the architecture guide](docs/ARCHITECTURE.md). Forge is available under the [MIT License](LICENSE).
