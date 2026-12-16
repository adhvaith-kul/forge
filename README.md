# Forge

Forge is an open-source, local-first studio for coordinating AI agents across software planning, design, coding, and review. You describe a feature, approve the plan, start its tasks, and decide what gets merged.

[Run the demo](#try-the-demo) · [Reproduce the results](#reproduce-the-results) · [Evaluation guide](output/study/README.md) · [Architecture](docs/ARCHITECTURE.md)

## Why we built it

A decision made in planning can get lost by the time a coding agent starts work. Repeating the entire conversation and every test log uses more input tokens. Forge keeps approved requirements available, lets you preview what a fresh agent session will receive, and makes long outputs searchable on demand. Smaller prompts can lower input costs when using a metered API. Supported coding CLIs can also use your existing provider login when your plan includes CLI access.

Our course project asks whether agents can work with less context and fewer tokens while still producing changes that pass the right tests.

## Try the demo

Use Git, npm and Node.js 24.3.0 on macOS or Linux. No GPU or model account is required. If you already extracted the project ZIP, start at `npm ci` in the folder containing `package.json`.

```sh
git clone https://github.com/adhvaith-kul/forge.git
cd forge
npm ci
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

## Reproduce the results

The [web client](apps/web), [server and demo fixtures](apps/server/src), and [shared implementation](packages) run from this repository. The [evaluation scripts](output/study) import the same context engine and build orchestrator used by the application. The seeded demo uses deterministic responses. The evaluation replays saved Codex answers.

After installing the Node dependencies, use a second terminal in the repository root. Python 3.12 is needed for the analyses. The tokenizer fetches its public vocabulary once. Regrading makes no paid model calls.

```sh
python3 -m venv .venv
. .venv/bin/activate
python3 -m pip install -r output/study/requirements.txt
npm run test:demo
npm run eval:replay
```

Compare the output with the [saved summary](output/study/summary.txt). The [evaluation guide](output/study/README.md) explains the 109 primary and 147 supplementary sessions, limitations, and optional live runs. See [per-session scores](output/study/orchestration-results.json) and [verification outcomes](output/study/verification.json).

| Experiment | Observed result |
| --- | --- |
| History length | At 1,200 prior test lines, the handoff averaged 18,998 tokens per session versus 49,415 with full replay and 18,926 with a project file. All three tasks passed under each method. |
| Repeated handoffs | Across two ten-step sequences, both methods passed 20/20. Forge used 9.1% fewer reported tokens than rolling memos. |
| Conflicting requirements | Forge selected the current approval in all 12 histories. All three strategies passed 12/12. |
| Verification | Four generated checks per contract caught 6/6 seeded defects versus 2/6 for the first case alone. No clean implementation was blocked. |

These small controlled studies measure individual stages. In the separate [complete workflow pilot](output/codex-eval/README.md), both workflows passed all three tasks. The Forge workflow included a walkthrough and review and used more tokens. No pilot task required a handoff.

### Walkthrough and troubleshooting

1. In PulseMetrics, compare a Diffmap excerpt to its highlighted change. In RelayHooks, open the retry blocker and look for the 24-hour limit. The seeded schedule spans 42.5 hours. Preview the next session to see the failed verification carried forward.
2. To try your own project, stop demo mode with Ctrl+C and use `npm start`. Set up a model in Settings, select a repository and ask “Reject whitespace-only task titles while preserving valid titles exactly.” Review the plan before starting the task. Live use can consume provider quota.
3. If port 4317 is busy, run `AL_PORT=4318 npm run dev:demo` and open port 4318. For a fresh demo without deleting prior work, run `AL_DATA_DIR="$(mktemp -d)" npm run dev:demo`. The startup banner uses the original name Assembly Line.
4. If the browser cannot load the client, run `npm run build:web` from the project root and restart. If evaluation cannot import tiktoken, activate the virtual environment in the same shell. Check `node -v` if Node rejects TypeScript or permission flags.

## Architecture and development

The browser uses **React and TypeScript**. A local **Node.js and Hono** server sends live updates over **WebSockets**. **SQLite** stores project state and indexes saved output for full-text search. **Git worktrees** isolate tasks, and **GitHub CLI** connects pull requests and CI. Verification supports shell and HTTP checks, plus an optional Playwright check for local previews. The browser check reports a skip when Playwright is unavailable.

Project state and usage records stay local. Hosted models receive the content sent in their requests. Unsent attachment drafts stay in the browser that created them.

```sh
npm test
npm run typecheck
npm run build:web
```

For implementation details, see [the architecture guide](docs/ARCHITECTURE.md). Forge is available under the [MIT License](LICENSE).
