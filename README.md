# Assembly Line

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
The app is reachable only from this Mac (127.0.0.1). Data lives in `~/Library/Application Support/AssemblyLine`, and ChatGPT tokens are stored in the macOS Keychain under "AssemblyLine".

Open **Providers** in the sidebar and choose **Sign in with ChatGPT**. Claude works through your existing Claude Code login.

> In ChatGPT → Settings → Usage, keep "let apps use credits after the limit" **off** so this app can never spend money. You can also cap the share of your weekly usage it may use.

## Everyday use
- **Structure.** Projects contain **groups**: persistent chats with chosen participants. Groups contain **discussions**: bounded sessions that start with fresh model sessions and the project briefing. A new discussion asks for a topic; left empty, it is named with the date and time.
- **Addressing.** Use `@GPT`, `@Claude` or `@all`. A message that starts with @mentions goes only to those participants. With no mention, the "To" chip shows who will get it.
- **Modes** (the menu in the header):
  - **Reply only when asked:** agents' questions to each other wait for your click.
  - **Automatic, up to N turns:** agents can ask each other, up to N automatic turns.
  - **Until they settle:** continues until every agent marks [settled], one needs you, or the ceiling is reached.

  All limits are enforced by the app.
- **While models work**, one line above the composer shows who is replying, who is next, the automatic-turn count, and Stop.
- **Documents.** Each discussion has one living document for its spec or plan. The models write and edit it directly and summarise their changes in the chat. Each change becomes a draft version (the chips under messages open the diff). You approve versions, and the document highlights everything changed since the last approved version, with undo per change.
- **Finish.** The Finish button writes the wrap-up, then shows a review sheet: the document version and the proposed decisions, open questions and disagreements, all pre-ticked. "Approve selected & end" closes the discussion. `/wrap` writes a wrap-up mid-discussion without ending it.
- **Review tab.** Everything waiting for your approval across the project.
- **Participants.** Click an avatar to change its model, effort or role, for this discussion or always.
- **Skills.** Type `/product-discovery`, `/architecture-review`, `/critical-review` or `/spec-finalization` in a message; models can also activate a skill themselves. Your own skills go in `~/Library/Application Support/AssemblyLine/skills/<name>/SKILL.md`.
- **No guessing.** The app uses explicit rules only. It never infers intent from your wording, never matches text by similarity, and never parses free-form model output into decisions.

## Development
```sh
npm test             # all tests, fake providers only (no subscription usage)
npm run typecheck && npm run typecheck:web
npm run dev:fake     # UI against scripted fake providers on :4318
node scripts/live-check.ts --yes   # small, capped live check against your real subscriptions
```
