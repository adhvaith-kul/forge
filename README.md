# Founders Office

A local-first workspace where you, GPT and Claude work through product ideas, requirements and architecture in persistent group chats. It runs on your existing **ChatGPT** and **Claude** subscriptions and needs no API keys.

- Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Milestones and acceptance criteria: [docs/PLAN.md](docs/PLAN.md)
- Live provider verification: [docs/LIVE-VERIFICATION.md](docs/LIVE-VERIFICATION.md)

## Requirements
- macOS with Node 26 or newer
- Claude Code CLI, signed in with your Claude subscription (`claude auth status` should show `claude.ai`)
- A ChatGPT Plus or Pro account. You sign in from inside the app.

## Run it
```sh
npm install
npm run build:web
npm start            # → http://127.0.0.1:4317/
```
The app is reachable only from this Mac (127.0.0.1). Data lives in `~/Library/Application Support/FoundersOffice`, and ChatGPT tokens are stored in the macOS Keychain under "FoundersOffice".

Open **Providers** in the sidebar and choose **Sign in with ChatGPT**. Claude works through your existing Claude Code login.

> In ChatGPT → Settings → Usage, keep "let apps use credits after the limit" **off** so this app can never spend money. You can also cap the share of your weekly usage it may use.

## Everyday use
- **Projects** contain **groups**. A group is a persistent chat with chosen participants. Each group holds **discussions**: bounded sessions that start with fresh model sessions and the project briefing.
- Address participants with `@GPT` / `@Claude` / `@all`. With no mention, the "To" chip shows who will receive the message.
- Modes: **Manual** (only the participants you address reply), **Bounded auto** (agents can address each other, up to N automatic turns), and **Until settled** (continues until they settle, hand a decision to you, repeat themselves, or hit the ceiling). All limits are enforced by the app.
- **Stop** cancels everything. **Wrap up** (or `/wrap`, or "wrap it up") ends the debate and produces one synthesis. **End** closes the discussion and turns the synthesis into knowledge proposals for you to review.
- Documents (right pane): models propose section edits; you accept them and approve versions. Knowledge items work the same way: models propose, you approve.
- Skills: `/product-discovery`, `/architecture-review`, `/critical-review`, `/spec-finalization` in a message. Models can also activate a skill themselves. Add your own skills in `~/Library/Application Support/FoundersOffice/skills/<name>/SKILL.md`.

## Development
```sh
npm test             # all tests, fake providers only (no subscription usage)
npm run typecheck && npm run typecheck:web
npm run dev:fake     # UI against scripted fake providers on :4318
node scripts/live-check.ts --yes   # small, capped live check against your real subscriptions
```
