# Assembly Line

An open-source, local-first, zero-telemetry AI software studio for solo founders and developers: go from a raw idea to verified, reviewed, and merged GitHub PRs in one place.

- **Multi-provider, cross-family collaboration** without copy-pasting specs: mix Claude, GPT/Codex, Gemini/Antigravity, OpenCode, and OpenRouter across Studio, Build, and Review.
- **Anti-sycophancy & simplicity built into the harness:** built-in *"Deeper, not bigger"* framing, external verification oracles, cross-family Axiomatic Design Matrix challenge passes, and TigerStyle safety/simplicity PR audits.
- **First-class Context Engine:** interactive `/context` grid inspector, `context-mode` output isolation, cache-aware epoch pruning, and deterministic DB-compiled handoffs (*"Compile, Don't Compact"*).
- **Visual Intent-First Review:** Diffmap-style PR walkthroughs (interactive architecture diagrams linked directly to code hunks) alongside cross-model verdicts and Playwright/DevTools runtime checks.
- **GitHub-native & collaboration-ready:** real local git repos, isolated worktrees, real GitHub PRs & CI, and approved Blueprint docs synced cleanly into `.assembly-line/`.

## Requirements
- Node.js 22.18+ (tested on Node 26 with built-in `node:sqlite`)
- Git + GitHub CLI (`gh`) for PR/CI automation
- Any supported agent CLI (**Claude Code**, **Codex CLI**, **Antigravity / Gemini CLI**, **OpenCode**) and/or API keys via `pi-ai` (Anthropic, OpenAI, Google, OpenRouter, Ollama)

## Quick Start
```sh
npm install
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
npm run typecheck      # server, packages, and web TypeScript checks
npm run build:web      # production Vite bundle
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the Axiomatic Design Matrix, Dual-Tier Runtime, and Context Engine details.
