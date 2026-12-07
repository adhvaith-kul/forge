# Assembly Line

An open-source, local-first, zero-telemetry AI software studio for solo founders and developers: go from a raw idea to verified, reviewed, and merged GitHub PRs in one place.

- **Multi-provider collaboration:** mix Claude, GPT/Codex, Gemini/Antigravity, OpenCode, and OpenRouter across Studio, Build, and Review.
- **Studio pipeline:** talk an idea through with PM, Architect, and Designer roles, then draft a **Scope Brief → Architecture → Cross-family Second Opinion**. Each step is one explicit model call you start, can stop, and approve; approving a plan creates its tasks.
- **Context Engine, honestly scoped:**
  - **Tier 1 (API keys via `pi-ai`)**: full control: an interactive `/context` grid, pin and prune individual items, cache-aware epoch pruning, and `context-mode` output isolation.
  - **Tier 2 (agent CLIs over ACP)**: a ledger of the items Assembly Line records for the session (system policy, briefs, replies), estimated at about 3.8 characters per token, and compiled handoffs ("Compile, Don't Compact"). It is an estimate, not a measure of the CLI's own context window, and it cannot see or prune the CLI's own file reads, tool output or memory.
- **Build and review:** each task runs in its own git worktree, then goes through cross-model review, with Diffmap-style PR walkthroughs.
- **GitHub-native:** real local git repos, isolated worktrees, real GitHub PRs and CI, and approved Blueprint docs synced into `.assembly-line/`.

## What is not here yet

- **No autonomous task queue.** You start each task yourself from Build. The orchestrator overview warns when active tasks touch the same files and suggests serializing their merges; it does not schedule work.
- **Browser check is optional.** The headless check (on by default in project settings, but only when Playwright is installed) loads the preview on loopback, blocks other hosts, and fails on a bad status, console errors or uncaught page errors. Without Playwright it reports a visible skip. There is no DevTools MCP integration.
- **Attachment drafts live in one browser.** Unsent files and pasted text in the message box are kept in that browser's storage (localStorage and IndexedDB) and are not synced between browsers or machines.

## Requirements
- Node.js 22.18+ (tested on Node 26 with built-in `node:sqlite`)
- Git + GitHub CLI (`gh`) for PR/CI automation
- Any supported agent CLI (**Claude Code**, **Codex CLI**, **Antigravity / Gemini CLI**, **OpenCode**) and/or API keys via `pi-ai` (Anthropic, OpenAI, Google, OpenRouter)
- A checkout of the `chassis` repository at `~/Developer/chassis` (or elsewhere, with `CHASSIS_ROOT` set): `npm install` runs `scripts/link-chassis.mjs`, which links `@chassis/chat` from it and fails when it is missing

## Quick Start
```sh
# only when chassis is not at ~/Developer/chassis:
# export CHASSIS_ROOT=/path/to/chassis
npm install            # also links @chassis/chat from $CHASSIS_ROOT
npm run build:web
npm start              # → http://127.0.0.1:4317/
```

Try it immediately with deterministic fake providers (zero API/subscription usage):
```sh
npm run dev:demo       # → http://127.0.0.1:4317/ with pre-seeded demo project
```

## Development
```sh
npm test               # full unit + integration + axiomatic-design test suite
npm run postinstall    # re-link @chassis/chat (for example in a new git worktree)
npm run typecheck      # server, packages, and web TypeScript checks
npm run build:web      # production Vite bundle
```

Optional runtime check: `npm i -D playwright && npx playwright install chromium`.

Licensed under the [MIT License](LICENSE).

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the Axiomatic Design Matrix, Dual-Tier Runtime, and Context Engine details.
