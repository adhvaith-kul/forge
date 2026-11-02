// Full-lifecycle live demo (docs/DEMO.md): drives the RUNNING app through a fresh "Recipe Planner" project, from the Product
// chat to merged code, pausing only where the owner decides. Every stage prints what it will do, which decisions it will
// need from you and roughly how many model turns it costs; nothing that calls a model happens without --yes.
//
//   node scripts/demo-live.ts setup --yes           no model calls: archive the old "Recipe Planner", create a fresh one, a
//                                                    throwaway repo in <data dir>-demo2/, connect it, set Build settings
//   node scripts/demo-live.ts product --yes         Product chat: MVP scope, spec, roadmap; chapter 2 settles an open question
//   node scripts/demo-live.ts design --yes          Design chat: design document + mockups, PM review, UI steps marked designed
//   node scripts/demo-live.ts engineering --yes     Engineering chat: technical design for the flagged step, steps + dependencies
//   node scripts/demo-live.ts build --yes           Work mode on, the CTO plans and starts; then watches tickets, reviews, merges
//   node scripts/demo-live.ts status | decisions    read-only: where the demo is / what waits for you (with ids)
//   node scripts/demo-live.ts off --yes             Work mode off (stops every agent of the project)
//   node scripts/demo-live.ts run config --yes      set the demo's run configuration (explicit: build the page, serve web/ on
//                                                    127.0.0.1:<--run-port, default 4380> with a tiny Node static server)
//   node scripts/demo-live.ts run start|restart --yes   run main (the clone's base branch tip) from the app's own checkout
//   node scripts/demo-live.ts run stop --yes | run status | run logs   (--ticket <id> runs that ticket's output instead)
//
// Your decisions (each needs --yes; `decisions` lists the ids):
//   approve-doc <documentId> [--version N]          approve the head version (or version N) of a document
//   confirm-chapter <chapterId> [--title T] [--summary S] [--skip]
//   knowledge approve|reject <id…|all>
//   ready <itemId…> | ready --eligible              mark steps Ready (each is checked against its gate first)
//   merge <ticketId> approve [--note N]             approve a merge that waits for you
//   merge <ticketId> reject --note N                reject it; the note goes to the worker as findings (required)
//   answer <questionId> [--option N] [--text T]     answer a question from the CTO
//   revert <ticketId>                               revert a merged ticket (a step ticket's step goes back to Ready; a docs ticket has no step)
//
// Every stage is resumable: finished steps are recorded in <data dir>-demo2/state.json, owner messages carry a fixed
// client id (the app ignores a repeat), and waiting only reads explicit fields (run, chapter, document, ticket and merge
// states), never model prose. Options: --port <n> (default 4317), --minutes <n> (how long `build` watches; default 90).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// ------------------------------------------------------------------------------------------------ arguments

const VALUE_FLAGS = new Set(['--run-port', '--ticket', '--port', '--version', '--title', '--summary', '--note', '--option', '--text', '--minutes', '--reviewer-model']);
const argv = process.argv.slice(2);
const step = argv[0];
const flags = new Map<string, string | true>();
const positional: string[] = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (VALUE_FLAGS.has(a)) { flags.set(a, argv[i + 1] ?? die(`${a} needs a value.`)); i++; } else if (a.startsWith('--')) flags.set(a, true); else positional.push(a);
}
const flag = (n: string) => { const v = flags.get(n); return typeof v === 'string' ? v : undefined; };
const yes = flags.has('--yes');
const port = Number(flag('--port') ?? process.env.AL_PORT ?? 4317);
const base = `http://127.0.0.1:${port}`;
const dataDir = (process.env.AL_DATA_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'AssemblyLine')).replace(/\/+$/, '');
/** Outside the data dir: the app refuses to connect a local repo inside its own data dir. */
const demoRoot = `${dataDir}-demo2`;
const stateFile = path.join(demoRoot, 'state.json');

const PROJECT_NAME = 'Recipe Planner';
const REVIEWER_MODEL = flag('--reviewer-model') ?? 'gpt-6.1-sol';
const DESCRIPTION = 'Plan a week of meals, pick recipes for each slot and get one combined shopping list. Local only.';
const CHARTER = [
  'Recipe Planner is a small web app on top of a tiny TypeScript library.',
  '- Screens: a weekly meal planner (7 days × breakfast, lunch, dinner), a recipe picker for a slot, and a combined shopping list for the week.',
  '- The library (src/lib) holds the data model and all logic: recipes, the week plan, and combining ingredients into a shopping list. It is pure and tested with `node --test`.',
  '- The page (web/) is static: plain HTML and modules, no framework. `npm run build:web` copies the library to web/lib with types stripped (Node only, no dependencies).',
  '- Local only: no server, no database, no accounts; the plan is kept in the browser (localStorage).',
  '- No new dependencies without the owner\'s approval; package.json is a protected file.',
  '- Every rule is explicit: when two quantities cannot be combined by a fixed conversion table, they are listed separately (never guessed).',
].join('\n');

// ------------------------------------------------------------------------------------------------ state

interface State {
  projectId?: string; repoPath?: string; repoId?: string; archived?: string[];
  /** Step key → when it finished. */
  done: Record<string, string>;
  /** Close-chapter step key → the chapter it closed. */
  chapters: Record<string, string>;
}
function loadState(): State {
  if (!fs.existsSync(stateFile)) return { done: {}, chapters: {} };
  const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as State;
  return { ...s, done: s.done ?? {}, chapters: s.chapters ?? {} };
}
const S = loadState();
function save() { fs.mkdirSync(demoRoot, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(S, null, 2)); }
function pid(): string { return S.projectId ?? die('No demo project yet. Run: node scripts/demo-live.ts setup --yes'); }

function die(msg: string): never { console.error(msg); process.exit(1); }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const one = (s: unknown, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// ------------------------------------------------------------------------------------------------ API

let token = '';
async function api(p: string, init: { method?: string; body?: unknown; allow?: number[] } = {}): Promise<any> {
  if (!token) {
    const html = await (await fetch(`${base}/`)).text().catch(() => die(`The app is not running at ${base}.`));
    token = /name="al-token" content="([^"]+)"/.exec(html)?.[1] ?? die('Could not read the app token from the page.');
  }
  const res = await fetch(`${base}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': token, 'content-type': 'application/json', origin: base },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && !init.allow?.includes(res.status)) die(`${init.method ?? 'GET'} ${p} → ${res.status}: ${body.error ?? JSON.stringify(body)}${body.code ? ` (${body.code})` : ''}`);
  return res.ok ? body : { ...body, status: res.status };
}

type Stage = 'define' | 'design' | 'plan';
const CHAT: Record<Stage, string> = { define: 'the Product chat', design: 'the Design chat', plan: 'the Engineering chat' };
const rooms = async (): Promise<any[]> => (await api(`/projects/${pid()}/rooms`)).rooms;
async function room(stage: Stage) {
  return (await rooms()).find(r => r.stage === stage) ?? die(`The project has no ${CHAT[stage]}.`);
}
/** The chat's lead (explicit leadId) and its other active agent; handles come from the app, never hard-coded. */
function cast(r: any) {
  const active = (r.participants as any[]).filter(p => p.active);
  const lead = active.find(p => p.id === r.leadId) ?? die(`${CHAT[r.stage as Stage]} has no lead agent. Check its agents in the app.`);
  const member = active.find(p => p.id !== r.leadId) ?? die(`${CHAT[r.stage as Stage]} has only one agent; the demo needs two.`);
  return { lead, member, at: (p: any) => `@${p.handle}` };
}

const url = {
  app: () => `${base}/`,
  chat: (r: any, chapterId?: string) => `${base}/p/${pid()}/g/${r.group.id}/d/${chapterId ?? r.current.id}`,
  plan: () => `${base}/p/${pid()}/plan`,
  design: () => `${base}/p/${pid()}/design`,
  build: (tab = 'overview') => `${base}/p/${pid()}/build/${tab}`,
  usage: () => `${base}/usage`,
};

/** Every chat's current chapter reads the demo repo (a new chapter does not inherit its predecessor's repo). */
async function attachRepo() {
  if (!S.repoId) return;
  for (const r of await rooms()) {
    const v = await api(`/discussions/${r.current.id}`);
    if (v.repoId !== S.repoId) await api(`/discussions/${r.current.id}`, { method: 'PATCH', body: { repoId: S.repoId } });
  }
}

/** Roadmap leaves (the steps tickets are cut from), dropped ones left out. */
async function leaves(): Promise<any[]> {
  const out: any[] = [];
  const walk = (n: any) => { if (n.children?.length) n.children.forEach(walk); else if (n.status !== 'dropped') out.push(n); };
  (await api(`/projects/${pid()}/roadmap`)).tree.forEach(walk);
  return out;
}
const documents = async (): Promise<any[]> => (await api(`/projects/${pid()}/documents`)).documents ?? [];
const docOf = async (kind: string) => (await documents()).find(d => d.kind === kind);
const approved = (d: any) => !!d && d.approvedNumber != null && d.approvedNumber === d.headNumber;

// ------------------------------------------------------------------------------------------------ waiting

/**
 * Posts an owner message (fixed client id, so a repeat is ignored) and waits until the agents it started are done: no
 * active run for two polls in a row and at least one agent message after it. Failed runs are reported from their fields.
 */
async function say(stage: Stage, key: string, text: string, minutes = 20) {
  const r = await room(stage);
  const handles = new Map<string, string>((await rooms()).flatMap(x => x.participants.map((p: any) => [p.id, `@${p.handle}`])));
  console.log(`\n→ ${CHAT[stage]}: ${one(text, 200)}`);
  const posted = await api(`/discussions/${r.current.id}/messages`, { method: 'POST', body: { text, clientId: `demo2:${pid()}:${key}` } });
  const msg = posted.message ?? die(`Unexpected reply to the message: ${JSON.stringify(posted)}`);
  console.log(`  Watch it: ${url.chat(r)}`);
  const end = Date.now() + minutes * 60_000;
  let quiet = 0; let printed = 0; const told = new Set<string>();
  for (;;) {
    const v = await api(`/discussions/${r.current.id}`);
    const replies = (v.messages as any[]).filter(m => m.authorKind === 'agent' && m.seq > msg.seq && m.status !== 'streaming');
    for (const m of replies.slice(printed)) console.log(`  ${handles.get(m.participantId) ?? 'agent'}: ${one(m.text)}`);
    printed = replies.length;
    for (const run of v.runs as any[]) {
      if (run.status === 'awaiting_approval' && !told.has(run.id)) { told.add(run.id); console.log(`  ${handles.get(run.participantId) ?? 'An agent'} waits for your approval to reply: ${url.chat(r)}`); }
    }
    quiet = v.runs.length === 0 ? quiet + 1 : 0;
    if (quiet >= 2) {
      const runs = ((await api(`/discussions/${r.current.id}/runs`)).runs as any[]).filter(x => x.createdAt >= msg.createdAt);
      for (const f of runs.filter(x => x.status === 'failed' && !told.has(x.id))) {
        told.add(f.id); console.log(`  ⚠ ${handles.get(f.participantId) ?? 'An agent'}'s turn failed: ${f.errorCode ?? ''} ${one(f.errorMessage, 200)}`);
      }
      if (replies.length) return replies;
      if (runs.length && runs.every(x => ['failed', 'cancelled'].includes(x.status))) die(`No agent replied in ${CHAT[stage]}; see the failures above. Fix the cause, then re-run this stage.`);
      if (quiet >= 6) die(`No agent replied in ${CHAT[stage]} (no run started). Check ${url.chat(r)}, then re-run this stage.`);
    }
    if (Date.now() > end) { console.log(`  Timed out after ${minutes} min; the agents may still be working. Re-run this stage to keep waiting.`); process.exit(2); }
    await sleep(4000);
  }
}

/** Closes the chat's current chapter (once) and waits for the lead's proposed title and summary. */
async function closeChapter(stage: Stage, key: string) {
  let r = await room(stage);
  const id = S.chapters[key] ?? r.current.id;
  if (!S.chapters[key]) { S.chapters[key] = id; save(); }
  const find = async () => ((await api(`/rooms/${r.group.id}/chapters`)).chapters as any[]).find(c => c.id === id);
  if ((await find())?.state === 'open') {
    console.log(`\n→ ${CHAT[stage]}: close the chapter; the lead agent proposes its title and summary`);
    await api(`/discussions/${id}/close-chapter`, { method: 'POST', body: {} });
  }
  const end = Date.now() + 10 * 60_000;
  process.stdout.write('  Waiting for the proposal');
  for (;;) {
    const c = await find();
    if (c && c.state !== 'closing' && c.state !== 'open') {
      process.stdout.write(' ✓\n');
      if (c.proposalError) console.log(`  The lead could not propose a title (${c.proposalError}); you can type one.`);
      else if (c.state === 'proposed') console.log(`  Proposed title: ${c.proposedTitle}\n  Proposed summary: ${one(c.proposedSummary, 400)}`);
      break;
    }
    if (Date.now() > end) { process.stdout.write(' — timed out; re-run this stage to keep waiting\n'); process.exit(2); }
    process.stdout.write('.');
    await sleep(3000);
  }
  await attachRepo();
  r = await room(stage);
  console.log(`  The next chapter is open: ${url.chat(r)}`);
}

async function chapterState(stage: Stage, key: string) {
  const id = S.chapters[key];
  if (!id) return undefined;
  const r = await room(stage);
  return ((await api(`/rooms/${r.group.id}/chapters`)).chapters as any[]).find(c => c.id === id);
}

// ------------------------------------------------------------------------------------------------ stages

interface Step {
  key: string;
  /** What the step does (printed before --yes). A step without `live` is a check of your decisions. */
  live?: string;
  run: () => Promise<unknown>;
}
interface StageDef { name: string; decisions: string[]; turns: string; steps: Step[] }

/** Stops the stage with what waits for you; re-running continues from here. */
function waitForOwner(stageName: string, lines: string[]): never {
  console.log(`\nWaiting for your decision:\n${lines.map(l => `  - ${l}`).join('\n')}`);
  console.log(`\nThen continue: node scripts/demo-live.ts ${stageName} --yes`);
  process.exit(0);
}

async function runStage(def: StageDef) {
  pid();
  const pending = def.steps.filter(s => s.live && !S.done[s.key]);
  console.log(`${def.name}: ${pending.length ? `${pending.length} model step(s) to go` : 'no model steps left'}.`);
  if (pending.length) {
    console.log(`This stage will:\n${pending.map(s => `  - ${s.live}`).join('\n')}`);
    console.log(`It will ask you to:\n${def.decisions.map(d => `  - ${d}`).join('\n')}`);
    console.log(`Estimate: ${def.turns}`);
    if (!yes) { console.log('\nNothing was done. Re-run with --yes to go ahead.'); process.exit(0); }
  }
  await attachRepo();
  for (const s of def.steps) {
    if (S.done[s.key]) continue;
    await s.run();
    if (s.live) { S.done[s.key] = new Date().toISOString(); save(); }
  }
  S.done[`stage:${def.name}`] = new Date().toISOString(); save();
}

/** A chapter must be confirmed (or skipped) by you before the stage goes on. */
const confirmedGate = (stage: Stage, key: string, stageName: string): Step => ({ key: `${key}:confirmed`, run: async () => {
  const c = await chapterState(stage, key);
  if (!c || c.state === 'closed') return;
  const r = await room(stage);
  waitForOwner(stageName, [`Confirm the chapter "${c.proposedTitle ?? `Chapter ${c.n}`}" (${CHAT[stage]}): ${url.chat(r, c.id)}`,
    `or here: node scripts/demo-live.ts confirm-chapter ${c.id} --yes   (add --title "…" / --summary "…" to edit, or --skip)`]);
} });

/** A document of this kind must exist and its latest version be approved by you. */
const approvedGate = (kind: string, label: string, stageName: string, where: Stage): Step => ({ key: `${kind}:approved`, run: async () => {
  const d = await docOf(kind);
  const r = await room(where);
  if (!d) waitForOwner(stageName, [`There is no ${label} yet (no document of kind "${kind}"). Ask for it in ${CHAT[where]}: ${url.chat(r)}`]);
  if (approved(d)) { console.log(`\n✓ ${label} "${d.title}" v${d.approvedNumber} is approved.`); return; }
  waitForOwner(stageName, [`Read and approve the ${label} "${d.title}" v${d.headNumber} (document pane in ${CHAT[where]}): ${url.chat(r)}`,
    `or here: node scripts/demo-live.ts approve-doc ${d.id} --yes`]);
} });

async function productStage(): Promise<StageDef> {
  const r = await room('define');
  const { lead, member, at } = cast(r);
  const guestRoom = await room('design');
  const guest = cast(guestRoom).lead;
  const name = 'product';
  return {
    name, turns: `about 12–20 agent turns (${at(lead)} on ${lead.provider}, ${at(member)} on ${member.provider}, ${at(guest)} once as a guest) and 2 chapter summaries.`,
    decisions: ['confirm (or edit) the two chapter titles and summaries', 'approve the spec version', 'approve or reject the proposed Knowledge'],
    steps: [
      { key: 'product.scope', live: `${CHAT.define}: ${at(lead)} and ${at(member)} scope the MVP`, run: () => say('define', 'product.scope',
        `${at(lead)} ${at(member)} We're starting a new project: Recipe Planner.\n\n${CHARTER}\n\nScope the MVP together: who it's for, what each of the three screens must do, and what is out of scope. Keep it small. Agree in a few turns; don't write the spec yet.`) },
      { key: 'product.spec', live: `${CHAT.define}: ${at(lead)} writes the spec (create_document), ${at(member)} reviews it`, run: () => say('define', 'product.spec',
        `${at(lead)} ${at(member)} ${at(lead)}: write the spec now with create_document (kind spec): goals, users, MVP scope and out of scope, the data model (Recipe, Ingredient with quantity and unit, WeekPlan, ShoppingList), each screen's behaviour, acceptance criteria per feature, and an "Open questions" section that includes how the shopping list combines the same ingredient in different units. ${at(member)}: review it for feasibility and say what you'd change; ${at(lead)} applies the agreed edits with edit_document.`) },
      { key: 'product.roadmap', live: `${CHAT.define}: the roadmap (phase, features, steps; UI steps marked has_ui; one integration step marked needs_tech_design)`, run: () => say('define', 'product.roadmap',
        `${at(lead)} ${at(member)} Plan the roadmap with the roadmap tools. One phase "MVP"; features for the library, the weekly planner, the recipe picker and the shopping list; under each, subfeatures and small steps (one step = one ticket: one function with its tests, or one part of one screen), each with acceptance criteria. Link every step to its spec section (roadmap_link, type spec) and set it specified. Set has_ui on every step that changes a screen. Set needs_tech_design on exactly one step: the integration step that wires web/ to the library (storage of the week plan and the shopping-list data flow). Include one step "Add an npm start script that serves web/ with Node" (it changes package.json, so it needs a security review and my merge). Set depends_on where order matters.`, 30) },
      { key: 'product.close1', live: `${CHAT.define}: close chapter 1 (${at(lead)} proposes its title and summary)`, run: () => closeChapter('define', 'product.close1') },
      confirmedGate('define', 'product.close1', name),
      { key: 'product.units', live: `${CHAT.define}, chapter 2: the open question on units, with ${at(guest)} from ${CHAT.design} as a guest`, run: () => say('define', 'product.units',
        `${at(lead)} ${at(member)} ${at(guest)} One open question from the spec: how does the shopping list combine the same ingredient across recipes when units differ (200 g + 1 cup of flour; 2 tbsp + 1 tsp of oil)? ${at(guest)} joins from ${CHAT.design} for how it reads on the list. Decide one exact rule the library can implement: a fixed conversion table for a small set of units, and anything it cannot convert is listed separately — never estimated.`) },
      { key: 'product.units-record', live: `${CHAT.define}: ${at(lead)} records the rule in the spec and proposes it as Knowledge`, run: () => say('define', 'product.units-record',
        `${at(lead)} Record the decision: update the spec's shopping list section and close the open question with edit_document, and propose the rule as Knowledge (propose_knowledge) so Design and Engineering follow it.`) },
      { key: 'product.close2', live: `${CHAT.define}: close chapter 2`, run: () => closeChapter('define', 'product.close2') },
      confirmedGate('define', 'product.close2', name),
      approvedGate('spec', 'spec', name, 'define'),
      { key: 'product.check', run: async () => {
        const l = await leaves();
        const ui = l.filter(i => i.hasUi); const tech = l.filter(i => i.needsTechDesign);
        console.log(`\nRoadmap: ${l.length} steps, ${ui.length} with a UI, ${tech.length} needing a technical design. ${url.plan()}`);
        if (!l.length || !ui.length || !tech.length) waitForOwner(name, [`The roadmap is missing ${[!l.length && 'steps', !ui.length && 'steps marked has_ui', !tech.length && 'a step marked needs_tech_design'].filter(Boolean).join(' and ')}. Ask in ${CHAT.define}: ${url.chat(await room('define'))}`]);
        const k = (await api(`/projects/${pid()}/review`)).knowledge as any[];
        if (k.length) console.log(`Knowledge waiting for you (${k.length}): ${k.map(i => `"${one(i.title, 60)}" [${i.id}]`).join(', ')}\n  node scripts/demo-live.ts knowledge approve all --yes   (or reject; or in the app's Review)`);
        console.log(`\nProduct done. Next: node scripts/demo-live.ts design`);
      } },
    ],
  };
}

async function designStage(): Promise<StageDef> {
  const r = await room('design');
  const { lead, member, at } = cast(r);
  const name = 'design';
  return {
    name, turns: `about 6–10 agent turns (${at(lead)} on ${lead.provider}, ${at(member)} on ${member.provider}) and 1 chapter summary.`,
    decisions: ['approve the design version (with its mockups)', 'confirm (or edit) the chapter title and summary'],
    steps: [
      approvedGate('spec', 'spec', name, 'define'),
      { key: 'design.mockups', live: `${CHAT.design}: ${at(lead)} writes the design document and three mockups (week, picker, shopping list)`, run: () => say('design', 'design.mockups',
        `${at(lead)} Design the Recipe Planner MVP from the approved spec (read_document), the roadmap (roadmap_read) and the approved Knowledge. Create the design document (create_document, kind design): layout, components, states (empty, error), keyboard use and accessibility, and how the shopping list shows quantities it could not combine. Then make three mockups with mockup_create: "week" (7 days × breakfast, lunch, dinner), "picker" (choose a recipe for one slot, with search) and "shopping" (the combined list for the week). Link the screens to each other with data-screen. Link every has_ui step to its section of the design (roadmap_link, type design).`, 30) },
      { key: 'design.review', live: `${CHAT.design}: ${at(member)} reviews the design against the spec; ${at(lead)} applies the agreed changes`, run: () => say('design', 'design.review',
        `${at(member)} ${at(lead)} ${at(member)}: review the design and the mockups against the spec and list concrete changes, if any. ${at(lead)}: apply the agreed changes (edit_document, mockup_update).`, 30) },
      approvedGate('design', 'design', name, 'design'),
      { key: 'design.designed', live: `${CHAT.design}: ${at(lead)} marks the UI steps designed (they link to the approved design)`, run: () => say('design', 'design.designed',
        `${at(lead)} The design is approved. Mark each has_ui step designed with roadmap_set_status; each one must link to the approved design. Reply with the steps you marked.`) },
      { key: 'design.check', run: async () => {
        const ui = (await leaves()).filter(i => i.hasUi);
        const open = ui.filter(i => ['planned', 'specified'].includes(i.status));
        const d = await docOf('design');
        const screens = d ? (await api(`/documents/${d.id}/mockups`)).screens as any[] : [];
        console.log(`\nDesign: ${screens.length} mockup screen(s); ${ui.length - open.length} of ${ui.length} UI steps designed. ${url.design()}`);
        if (open.length) {
          const why = await Promise.all(open.map(async i => `"${i.title}": needs ${(await api(`/roadmap/items/${i.id}/gate?status=designed`)).missing.join(', ') || 'to be marked designed'}`));
          waitForOwner(name, [...why, `Ask ${at(lead)} in ${CHAT.design} to finish them: ${url.chat(r)}`]);
        }
      } },
      { key: 'design.close', live: `${CHAT.design}: close the chapter`, run: () => closeChapter('design', 'design.close') },
      confirmedGate('design', 'design.close', name),
      { key: 'design.next', run: async () => console.log(`\nDesign done. Next: node scripts/demo-live.ts engineering`) },
    ],
  };
}

async function engineeringStage(): Promise<StageDef> {
  const r = await room('plan');
  const { lead, member, at } = cast(r);
  const name = 'engineering';
  const flagged = (await leaves()).filter(i => i.needsTechDesign);
  const target = flagged.length ? flagged.map(i => `"${i.title}" [${i.id}]`).join(', ') : 'the integration step (none is flagged yet: flag it with needs_tech_design)';
  return {
    name, turns: `about 5–8 agent turns (${at(lead)} on ${lead.provider}, ${at(member)} on ${member.provider}) and 1 chapter summary.`,
    decisions: ['approve the technical design version', 'confirm (or edit) the chapter title and summary', 'mark the first batch of steps Ready'],
    steps: [
      approvedGate('design', 'design', name, 'design'),
      { key: 'eng.tech', live: `${CHAT.plan}: ${at(lead)} writes the technical design for ${target}`, run: () => say('plan', 'eng.tech',
        `${at(lead)} Write the technical design (create_document, kind tech) for ${target}, and the architecture around it: the module layout in src/lib, the data types, the storage adapter (the library stays pure; the page keeps the week plan in localStorage through a small adapter), the unit rule from Knowledge, and how web/ loads the library built by \`npm run build:web\`. Read the repository first. Link the flagged step to it (roadmap_link, type tech).`, 30) },
      { key: 'eng.steps', live: `${CHAT.plan}: ${at(lead)} sizes the steps and sets dependencies; ${at(member)} checks them against the spec`, run: () => say('plan', 'eng.steps',
        `${at(lead)} ${at(member)} ${at(lead)}: go through the steps on the roadmap: each must be one ticket of work with testable acceptance criteria; split any that are too big (link a new step to its spec section, and to the design if it has a UI, and set it specified, or designed when it has a UI). Set depends_on so the library comes before the screens that use it. ${at(member)}: check the result against the spec.`, 30) },
      { key: 'eng.close', live: `${CHAT.plan}: close the chapter`, run: () => closeChapter('plan', 'eng.close') },
      confirmedGate('plan', 'eng.close', name),
      approvedGate('tech', 'technical design', name, 'plan'),
      { key: 'eng.ready', run: async () => {
        const l = await leaves();
        const started = l.filter(i => ['ready', 'in_progress', 'in_review', 'done'].includes(i.status));
        if (started.length) { console.log(`\n${started.length} step(s) are Ready or further. Next: node scripts/demo-live.ts build`); return; }
        const eligible = await readyEligible(l);
        waitForOwner(name, [eligible.length
          ? `Mark the first batch of steps Ready (${eligible.length} pass their gates): node scripts/demo-live.ts ready --eligible --yes, or pick ids with \`ready <id…>\`, or on the roadmap: ${url.plan()}`
          : `No step passes its Ready gate yet; \`node scripts/demo-live.ts decisions\` lists what each one misses.`]);
      } },
    ],
  };
}

async function readyEligible(l?: any[]) {
  const list = (l ?? await leaves()).filter(i => ['planned', 'specified', 'designed'].includes(i.status));
  const out: any[] = [];
  for (const i of list) if (!(await api(`/roadmap/items/${i.id}/gate?status=ready`)).missing.length) out.push(i);
  return out;
}

async function buildStage(): Promise<StageDef> {
  const name = 'build';
  return {
    name, turns: 'the CTO (Claude) a few turns per event; per ticket one worker (+ its sub-agents), QA tests first, the GPT reviewer, the Designer on UI tickets, Security when package.json changes, and the Writer after merges: roughly 5–8 agent runs per step.',
    decisions: ['merges that wait for you (protected paths such as package.json, or anything the merge policy does not allow the CTO to merge)', 'questions or escalations from the CTO', 'Ready for later batches of steps'],
    steps: [
      { key: 'build.gate', run: async () => {
        const l = await leaves();
        if (!l.some(i => ['ready', 'in_progress', 'in_review', 'done'].includes(i.status))) waitForOwner(name, ['Mark the first steps Ready: node scripts/demo-live.ts ready --eligible --yes']);
      } },
      { key: 'build.workmode', live: 'turn Work mode ON for "Recipe Planner" (only this project)', run: async () => {
        await api(`/projects/${pid()}/work-mode`, { method: 'POST', body: { on: true } });
        console.log(`\nWork mode is on. ${url.build()}`);
      } },
      { key: 'build.kickoff', live: 'send the CTO chat one message: plan the Ready steps and start (at most two workers at a time)', run: async () => {
        await api(`/projects/${pid()}/cto/messages`, { method: 'POST', body: { text:
          'Plan the build of the Ready steps on the roadmap and start. Work in dependency order with at most two workers at a time. QA writes the failing tests first; reviewers follow the Build settings; the Writer documents what merged. The step that changes package.json needs a security review and my merge. If anything is unclear, ask me a question instead of guessing.' } });
        console.log(`\n→ the CTO chat: plan and start. ${url.build('cto')}`);
      } },
      { key: 'build.watch', run: () => watch(name) },
    ],
  };
}

// ------------------------------------------------------------------------------------------------ build watch

async function snapshot() {
  const p = pid();
  const [tickets, agents, merges, cto, review] = await Promise.all([api(`/projects/${p}/tickets`), api(`/projects/${p}/agents`),
    api(`/projects/${p}/merges`), api(`/projects/${p}/cto`), api(`/projects/${p}/review`)]);
  const nodes = agents.nodes as any[];
  // The CTO's process stays alive between turns, so it is always in `running`; whether the CTO is working is its own
  // explicit state (cto.session.busy, cto.pendingEvents). `running` here is every other agent that runs.
  const isCto = new Set(nodes.filter(n => n.kind === 'cto').map(n => n.id as string));
  return { tickets: tickets.tickets as any[], nodes, running: (agents.running as string[]).filter(id => !isCto.has(id)), workMode: !!agents.workMode,
    merges: (merges.merges ?? merges) as any[], cto, review };
}

const WAITING_PAUSES = ['waiting_for_owner', 'review_failed', 'usage_limit'];
/** What waits for you in Build, from explicit fields only. */
function buildDecisions(s: Awaited<ReturnType<typeof snapshot>>) {
  const title = (id: string) => s.tickets.find(t => t.id === id)?.title ?? id;
  const out: string[] = [];
  for (const m of s.review.merges as any[]) out.push(`Merge "${title(m.ticketId)}" waits for you (${(m.reasons ?? []).join('; ') || 'policy'}): node scripts/demo-live.ts merge ${m.ticketId} approve --yes  (or reject --note \"…\" --yes) · ${url.build('merges')}`);
  for (const q of s.review.questions as any[]) out.push(`The CTO asks: ${one(q.text, 200)}${q.options?.length ? ` [options: ${q.options.map((o: string, i: number) => `${i}: ${o}`).join(' | ')}]` : ''}\n    node scripts/demo-live.ts answer ${q.id} --text "…" --yes  (or --option N)`);
  for (const t of s.tickets) {
    if (t.state.phase === 'escalated') out.push(`Ticket "${t.title}" is escalated to you: ${url.build('tickets')}`);
    else if (t.state.paused && WAITING_PAUSES.includes(t.state.paused.reason)) out.push(`Ticket "${t.title}" is paused (${t.state.paused.reason}): ${url.build('tickets')}`);
  }
  return out;
}

async function watch(stageName: string) {
  const minutes = Number(flag('--minutes') ?? 90);
  const end = Date.now() + minutes * 60_000;
  console.log(`\nWatching Build (up to ${minutes} min; Ctrl-C is safe, re-run \`${stageName}\` to resume). ${url.build('team')}`);
  const seen = { tickets: new Map<string, string>(), nodes: new Map<string, string>(), merges: new Map<string, string>() };
  let first = true;
  for (;;) {
    const s = await snapshot();
    const title = (id: string) => s.tickets.find(t => t.id === id)?.title ?? id;
    const log = (line: string) => { if (!first) console.log(`  ${new Date().toLocaleTimeString()} ${line}`); };
    for (const t of s.tickets) {
      const sig = `${t.state.phase}${t.state.paused ? ` (paused: ${t.state.paused.reason})` : ''} · attempt ${t.state.attempt}`;
      const was = seen.tickets.get(t.id);
      if (was !== sig) log(`${was ? '' : '+ '}ticket "${t.title}"${t.kind && t.kind !== 'code' ? ` [${t.kind}]` : ''}: ${was ? `${was} → ` : ''}${sig}`);
      seen.tickets.set(t.id, sig);
    }
    for (const n of s.nodes) {
      const was = seen.nodes.get(n.id);
      if (was !== n.state) {
        const who = `${n.kind}${n.role ? `/${n.role}` : ''} ${n.name}`;
        log(was ? `${who}: ${n.state}${n.error ? ` (${one(n.error, 120)})` : ''}` : `+ ${who} (${n.modelObserved ?? n.modelRequested ?? 'model ?'})${n.parentId ? '' : ' at the top level'}`);
      }
      seen.nodes.set(n.id, n.state);
    }
    for (const m of s.merges) {
      const sig = `${m.status}${m.mergedBy ? ` by ${m.mergedBy}` : ''}`;
      if (seen.merges.get(m.id) !== sig) log(`merge "${title(m.ticketId)}": ${sig}${m.status === 'awaiting_owner' ? ` (${(m.reasons ?? []).join('; ')})` : ''}`);
      seen.merges.set(m.id, sig);
    }
    if (first) { console.log(`  Now: ${s.tickets.length} ticket(s), ${s.running.length} agent(s) running, ${s.merges.filter(m => m.status === 'merged').length} merged.`); first = false; }

    const decisions = buildDecisions(s);
    if (decisions.length) waitForOwner(stageName, decisions);
    const busy = s.running.length > 0 || s.cto.session.busy || s.cto.pendingEvents > 0;
    const openTickets = s.tickets.filter(t => !['merged', 'cancelled'].includes(t.state.phase));
    if (!busy && s.tickets.length && !openTickets.length) {
      const l = await leaves();
      const left = l.filter(i => !['done', 'dropped'].includes(i.status));
      const ready = l.filter(i => i.status === 'ready');
      console.log(`\nBuild is idle: ${s.tickets.length} ticket(s) finished; ${left.length} step(s) not done (${ready.length} Ready).`);
      if (left.length) {
        const eligible = await readyEligible(l);
        waitForOwner(stageName, [eligible.length ? `Mark the next batch Ready (${eligible.length} pass their gates): node scripts/demo-live.ts ready --eligible --yes`
          : ready.length ? `Ready steps without tickets: ask the CTO in the CTO chat: ${url.build('cto')}` : 'No step passes its Ready gate; `decisions` shows what each misses.']);
      }
      console.log(`Every step is done. Look at Usage (${url.usage()}), the Team chart (${url.build('team')}) and the merged code in the app's clone; then: node scripts/demo-live.ts off --yes`);
      return;
    }
    if (Date.now() > end) { console.log(`\nStopped watching after ${minutes} min (${openTickets.length} ticket(s) open, ${s.running.length} agent(s) running). Re-run \`node scripts/demo-live.ts ${stageName}\` to keep watching.`); process.exit(2); }
    await sleep(8000);
  }
}

// ------------------------------------------------------------------------------------------------ setup

function scaffold(repoPath: string) {
  const w = (f: string, c: string) => { fs.mkdirSync(path.dirname(path.join(repoPath, f)), { recursive: true }); fs.writeFileSync(path.join(repoPath, f), c); };
  w('README.md', `# Recipe Planner

${CHARTER}

## Layout
- \`src/lib/\`: the library (TypeScript, pure functions, no I/O).
- \`test/\`: tests for the library, run with \`npm test\` (\`node --test\`).
- \`web/\`: the static page. \`npm run build:web\` writes the library to \`web/lib/\` as plain JavaScript (types stripped by Node).
- \`scripts/build-web.mjs\`: that build step (Node only, no dependencies).
`);
  w('package.json', JSON.stringify({ name: 'recipe-planner', version: '0.1.0', private: true, type: 'module',
    scripts: { test: 'node --test', 'build:web': 'node scripts/build-web.mjs' } }, null, 2) + '\n');
  w('.gitignore', 'node_modules/\nweb/lib/\n');
  w('src/lib/types.ts', `export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type Meal = 'breakfast' | 'lunch' | 'dinner';
export interface Ingredient { name: string; quantity: number; unit: string }
export interface Recipe { id: string; title: string; servings: number; ingredients: Ingredient[] }
`);
  w('src/lib/week.ts', `import type { Day, Meal } from './types.ts';

export const DAYS: readonly Day[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const MEALS: readonly Meal[] = ['breakfast', 'lunch', 'dinner'];
`);
  w('src/lib/index.ts', `export type { Day, Meal, Ingredient, Recipe } from './types.ts';
export { DAYS, MEALS } from './week.ts';
`);
  w('test/week.test.ts', `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAYS, MEALS } from '../src/lib/index.ts';

test('a week has 7 days of 3 meals', () => {
  assert.equal(DAYS.length, 7);
  assert.deepEqual(MEALS, ['breakfast', 'lunch', 'dinner']);
});
`);
  w('web/index.html', `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Recipe Planner</title>
  <link rel="stylesheet" href="./style.css">
</head>
<body>
  <header><h1>Recipe Planner</h1></header>
  <main id="app"><p>Run <code>npm run build:web</code>, then open this page through a local web server.</p></main>
  <script type="module" src="./app.js"></script>
</body>
</html>
`);
  w('web/style.css', `body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 960px; padding: 16px; }
`);
  w('web/app.js', `import { DAYS, MEALS } from './lib/index.js';

document.getElementById('app').textContent = \`\${DAYS.length} days × \${MEALS.length} meals: the planner comes next.\`;
`);
  w('scripts/build-web.mjs', `// Copies src/lib/*.ts to web/lib/*.js with the types stripped by Node itself (no dependencies, no bundler).
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';

const from = 'src/lib';
const to = 'web/lib';
fs.rmSync(to, { recursive: true, force: true });
fs.mkdirSync(to, { recursive: true });
for (const f of fs.readdirSync(from).filter(f => f.endsWith('.ts'))) {
  const js = stripTypeScriptTypes(fs.readFileSync(path.join(from, f), 'utf8'))
    .replace(/(from\\s+['"]\\.{1,2}\\/[^'"]+)\\.ts(['"])/g, '$1.js$2');
  fs.writeFileSync(path.join(to, f.replace(/\\.ts$/, '.js')), js);
}
console.log(\`Built \${to}\`);
`);
}

async function setup() {
  const projects = (await api('/projects')).projects as any[];
  const current = S.projectId ? projects.find(p => p.id === S.projectId) : undefined;
  if (S.done['setup'] && current) {
    console.log(`Already set up: project ${S.projectId} ("${PROJECT_NAME}"), repo ${S.repoPath}.\nTo start over, archive it in the app and delete ${stateFile}.`);
    return status();
  }
  const old = projects.filter(p => p.name === PROJECT_NAME && p.id !== S.projectId);
  console.log('Setup makes no model calls. This step will:');
  for (const p of old) console.log(`  - archive the existing project "${p.name}" [${p.id}] (archived, not deleted)`);
  console.log(`  - create the project "${PROJECT_NAME}" with its charter, and its Product, Design and Engineering chats
  - create a throwaway git repo in ${demoRoot}/ (src/lib, web/, tests with node --test, package.json without dependencies)
  - connect the repo to the three chats and the CTO
  - Build settings: GPT reviewer ${REVIEWER_MODEL} (medium), QA, Security and Writer on, check \`node --test\`,
    the CTO merges eligible changes, package.json stays protected (your merge)
  - Work mode stays OFF`);
  if (!yes) { console.log('\nNothing was done. Re-run with --yes to go ahead.'); process.exit(0); }

  for (const p of old) { await api(`/projects/${p.id}`, { method: 'PATCH', body: { archived: true } }); console.log(`Archived "${p.name}" [${p.id}]`); }
  S.archived = [...(S.archived ?? []), ...old.map(p => p.id)]; save();

  if (!S.repoPath || !fs.existsSync(path.join(S.repoPath, '.git'))) {
    const repoPath = path.join(demoRoot, `recipe-planner-${Date.now()}`);
    fs.mkdirSync(repoPath, { recursive: true });
    scaffold(repoPath);
    const g = (...a: string[]) => execFileSync('git', a, { cwd: repoPath, stdio: 'pipe' });
    g('init', '-q', '-b', 'main'); g('config', 'user.email', 'demo@assembly-line.local'); g('config', 'user.name', 'Recipe Planner demo');
    g('add', '.'); g('commit', '-qm', 'Scaffold: library, static page, tests');
    S.repoPath = repoPath; S.repoId = undefined; save();
    console.log(`Repo: ${repoPath}`);
  }
  if (!current) {
    const project = await api('/projects', { method: 'POST', body: { name: PROJECT_NAME, description: DESCRIPTION, instructions: CHARTER } });
    S.projectId = project.id; S.repoId = undefined; S.done = {}; S.chapters = {}; save();
    console.log(`Project: ${project.id}`);
  }
  const rs = await rooms();
  for (const r of rs) console.log(`  ${r.name} chat: ${(r.participants as any[]).filter(p => p.active).map(p => `@${p.handle}${p.id === r.leadId ? ' (lead)' : ''} ${p.model}`).join(', ') || 'no agents'}`);
  if (rs.length !== 3 || rs.some(r => (r.participants as any[]).filter(p => p.active).length < 2)) {
    console.log('⚠ A chat has fewer than two agents (is ChatGPT or Claude signed in?). Fix it in the app before `product`.');
  }
  if (!S.repoId) {
    const repo = await api(`/projects/${pid()}/repos`, { method: 'POST', body: { localPath: S.repoPath, wait: true } });
    S.repoId = repo.id ?? repo.repo?.id ?? die(`Unexpected repo response: ${JSON.stringify(repo)}`); save();
  }
  await attachRepo();
  await api(`/projects/${pid()}/cto/settings`, { method: 'PATCH', body: { repoId: S.repoId } });
  const settings = await api(`/projects/${pid()}/orchestrator/settings`);
  const globs = [...new Set([...(settings.protectedGlobs ?? []), 'package.json'])];
  await api(`/projects/${pid()}/orchestrator/settings`, { method: 'PATCH', body: {
    reviewers: [{ kind: 'gpt', model: REVIEWER_MODEL, effort: 'medium' }], mergePolicy: 'cto_merges_eligible', protectedGlobs: globs,
    checkCommands: ['node --test'], specialists: { qa: { enabled: true }, security: { enabled: true }, writer: { enabled: true } },
  } });
  S.done['setup'] = new Date().toISOString(); save();
  console.log(`\nSet up. Open the project: ${url.chat(rs.find(r => r.stage === 'define'))}\nNext (live): node scripts/demo-live.ts product`);
}

// ------------------------------------------------------------------------------------------------ read-only views

async function status() {
  const p = pid();
  const [rs, l, docs, s] = await Promise.all([rooms(), leaves(), documents(), snapshot()]);
  console.log(`Recipe Planner [${p}] · Work mode ${s.workMode ? 'ON' : 'off'} · repo ${S.repoPath}`);
  const stages = ['product', 'design', 'engineering', 'build'].map(n => `${n} ${S.done[`stage:${n}`] ? '✓' : '·'}`);
  console.log(`Stages: ${stages.join('  ')}`);
  for (const r of rs) {
    console.log(`\n${r.name} chat (${(r.participants as any[]).filter(x => x.active).map(x => `@${x.handle}`).join(' ')}): ${url.chat(r)}`);
    for (const c of r.chapters as any[]) console.log(`  chapter ${c.n} [${c.id}] ${c.state}: ${c.state === 'closed' ? c.title : c.proposedTitle ?? '—'} · ${c.messageCount} messages`);
  }
  console.log('\nDocuments:');
  for (const d of docs) console.log(`  ${d.kind.padEnd(6)} "${d.title}" [${d.id}] v${d.headNumber}${approved(d) ? ' approved' : d.approvedNumber ? ` (v${d.approvedNumber} approved)` : ' draft'}`);
  const by = new Map<string, number>();
  for (const i of l) by.set(i.status, (by.get(i.status) ?? 0) + 1);
  console.log(`\nRoadmap: ${l.length} steps · ${[...by].map(([k, v]) => `${v} ${k}`).join(', ') || 'none'} · ${url.plan()}`);
  console.log(`Build: ${s.tickets.length} ticket(s), ${s.running.length} agent(s) running, ${s.merges.filter(m => m.status === 'merged').length} merged (${s.merges.filter(m => m.mergedBy === 'cto').length} by the CTO, ${s.merges.filter(m => m.mergedBy === 'owner').length} by you) · ${url.build()}`);
  for (const t of s.tickets) console.log(`  ${t.id} "${t.title}" · ${t.state.phase}${t.state.paused ? ` (paused: ${t.state.paused.reason})` : ''}`);
  console.log(`\nWaiting for you: ${s.review.count} item(s) in Review. Details: node scripts/demo-live.ts decisions · Usage: ${url.usage()}`);
}

async function decisions() {
  const p = pid();
  const [rs, review, s] = await Promise.all([rooms(), api(`/projects/${p}/review`), snapshot()]);
  let n = 0;
  const h = (t: string) => console.log(`\n${t}`);
  for (const r of rs) for (const c of (r.chapters as any[]).filter(x => x.state === 'proposed')) {
    n++; h(`Chapter to confirm (${r.name} chat) [${c.id}]: ${c.proposalError ? `no proposal (${c.proposalError})` : `"${c.proposedTitle}"`}`);
    if (c.proposedSummary) console.log(`  ${one(c.proposedSummary, 400)}`);
    console.log(`  node scripts/demo-live.ts confirm-chapter ${c.id} --yes   (--title / --summary to edit, --skip)`);
  }
  for (const d of review.documents as any[]) {
    n++; h(`Document to approve [${d.document.id}]: "${d.document.title}" v${d.head.number}${d.approved ? ` (v${d.approved.number} approved)` : ''}`);
    console.log(`  node scripts/demo-live.ts approve-doc ${d.document.id} --yes`);
  }
  if ((review.knowledge as any[]).length) {
    n++; h('Knowledge to approve or reject:');
    for (const k of review.knowledge as any[]) console.log(`  [${k.id}] ${k.kind}: ${one(k.title, 120)}`);
    console.log('  node scripts/demo-live.ts knowledge approve|reject <id…|all> --yes');
  }
  for (const line of buildDecisions(s)) { n++; h(line); }
  const l = await leaves();
  const candidates = l.filter(i => ['planned', 'specified', 'designed'].includes(i.status));
  if (candidates.length) {
    const gates = await Promise.all(candidates.map(async i => ({ i, missing: (await api(`/roadmap/items/${i.id}/gate?status=ready`)).missing as string[] })));
    const ok = gates.filter(g => !g.missing.length);
    if (ok.length) { n++; h(`Steps that can be marked Ready (${ok.length}):`); for (const g of ok) console.log(`  [${g.i.id}] ${g.i.title}`); console.log('  node scripts/demo-live.ts ready --eligible --yes   (or ready <id…>)'); }
    const blocked = gates.filter(g => g.missing.length);
    if (blocked.length) { h(`Not yet Ready (${blocked.length}):`); for (const g of blocked) console.log(`  [${g.i.id}] ${g.i.title}: needs ${g.missing.join(', ')}`); }
  }
  if (!n) console.log('Nothing waits for you.');
}

// ------------------------------------------------------------------------------------------------ owner decisions

function confirm(what: string[]) {
  console.log(`This will:\n${what.map(w => `  - ${w}`).join('\n')}`);
  if (!yes) { console.log('\nNothing was done. Re-run with --yes to go ahead.'); process.exit(0); }
}

async function approveDoc() {
  const id = positional[0] ?? die('approve-doc <documentId> [--version N]');
  const v = await api(`/documents/${id}`);
  const n = flag('--version') ? Number(flag('--version')) : v.head?.number;
  const version = (v.versions as any[]).find(x => x.number === n) ?? die(`Version ${n} not found.`);
  confirm([`approve "${v.document.title}" v${version.number} (${v.document.kind})`]);
  await api(`/documents/${id}/versions/${version.id}/approve`, { method: 'POST', body: {} });
  console.log('Approved.');
}

async function confirmChapter() {
  const id = positional[0] ?? die('confirm-chapter <chapterId> [--title T] [--summary S] [--skip]');
  const skip = flags.has('--skip');
  const title = flag('--title'); const summary = flag('--summary');
  confirm([skip ? 'close the chapter without a title (it is named "Chapter n · date")'
    : `confirm the chapter${title ? ` as "${title}"` : ' with the proposed title'}${summary ? ' and your summary' : ''}`]);
  await api(`/discussions/${id}/chapter`, { method: 'POST', body: skip ? { skip: true } : { ...(title ? { title } : {}), ...(summary ? { summary } : {}) } });
  console.log('Chapter confirmed.');
}

async function knowledge() {
  const [verb, ...ids] = positional;
  if (verb !== 'approve' && verb !== 'reject') die('knowledge approve|reject <id…|all>');
  const pending = (await api(`/projects/${pid()}/review`)).knowledge as any[];
  const chosen = ids[0] === 'all' ? pending.map(k => k.id) : ids;
  if (!chosen.length) die(pending.length ? 'Name the ids, or all.' : 'No Knowledge waits for you.');
  confirm(chosen.map(id => `${verb} [${id}] ${one(pending.find(k => k.id === id)?.title ?? '', 100)}`));
  await api(`/projects/${pid()}/knowledge/bulk`, { method: 'POST', body: { ids: chosen, status: verb === 'approve' ? 'approved' : 'rejected' } });
  console.log('Done.');
}

async function ready() {
  const l = await leaves();
  const items = flags.has('--eligible') ? await readyEligible(l) : positional.map(id => l.find(i => i.id === id) ?? die(`No step ${id}.`));
  if (!items.length) die(flags.has('--eligible') ? 'No step passes its Ready gate; see `decisions`.' : 'ready <itemId…> | ready --eligible');
  for (const i of items) {
    const missing = (await api(`/roadmap/items/${i.id}/gate?status=ready`)).missing as string[];
    if (missing.length) die(`"${i.title}" can't be Ready yet: it needs ${missing.join(', ')}.`);
  }
  confirm(items.map(i => `mark "${i.title}" Ready${i.hasUi ? ' (UI)' : ''}${i.needsTechDesign ? ' (technical design)' : ''}`));
  for (const i of items) await api(`/roadmap/items/${i.id}/status`, { method: 'POST', body: { status: 'ready', reason: 'Demo: first batch approved by the owner' } });
  console.log(`${items.length} step(s) Ready.${S.done['build.kickoff'] ? '' : ' Next: node scripts/demo-live.ts build'}`);
}

async function merge() {
  const [ticketId, verb] = positional;
  if (!ticketId || (verb !== 'approve' && verb !== 'reject')) die('merge <ticketId> approve [--note N] | merge <ticketId> reject --note N');
  const note = flag('--note');
  // A rejection reaches the worker as its next output's findings, so it needs the reason.
  if (verb === 'reject' && !note?.trim()) die('merge <ticketId> reject needs --note "what to change" (the worker gets it as findings).');
  const card = ((await api(`/projects/${pid()}/review`)).merges as any[]).find(m => m.ticketId === ticketId) ?? die('That ticket has no merge waiting for you.');
  const t = (await api(`/tickets/${ticketId}`)).ticket;
  confirm([`${verb} the merge of "${t.title}" at ${card.commitSha.slice(0, 12)} (why it waits for you: ${(card.reasons ?? []).join('; ') || '—'})`,
    ...(verb === 'approve' ? ['the app re-checks it and merges into the base branch of its own clone of the demo repo (nothing is pushed)'] : []),
    ...(note ? [`with your note: "${note}"${verb === 'reject' ? ' (sent to the worker as findings)' : ''}`] : [])]);
  const r = await api(`/tickets/${ticketId}/merge`, { method: 'POST', body: { decision: verb, commitSha: card.commitSha, ...(note ? { note } : {}) } });
  // An approval is recorded first and merged right after (the app re-checks it): wait for the merge's own result.
  const PENDING = ['awaiting_owner', 'ready_to_merge', 'merging'];
  let m = r.merge;
  for (const end = Date.now() + 120_000; verb === 'approve' && m?.id && PENDING.includes(m.status) && Date.now() < end;) {
    await sleep(1000);
    const all = await api(`/projects/${pid()}/merges`);
    m = ((all.merges ?? all) as any[]).find(x => x.id === m.id) ?? m;
  }
  console.log(`Merge: ${m?.status ?? 'recorded'}${m?.status && PENDING.includes(m.status) ? ' (still pending after 2 min; the watcher reports the result)' : ''}${m?.outcome ? ` — ${m.outcome}` : ''}. Continue watching: node scripts/demo-live.ts build`);
}

async function answer() {
  const id = positional[0] ?? die('answer <questionId> [--option N] [--text T]');
  const option = flag('--option'); const text = flag('--text');
  if (option === undefined && !text) die('Give --option N or --text "…".');
  const q = ((await api(`/projects/${pid()}/review`)).questions as any[]).find(x => x.id === id) ?? die('No open question with that id.');
  confirm([`answer the CTO's question "${one(q.text, 120)}" with ${option !== undefined ? `option ${option}${q.options?.[Number(option)] ? ` (${q.options[Number(option)]})` : ''}` : ''}${option !== undefined && text ? ' and ' : ''}${text ? `"${one(text, 120)}"` : ''}`]);
  await api(`/cto/questions/${id}/answer`, { method: 'POST', body: { ...(option !== undefined ? { option: Number(option) } : {}), ...(text ? { text } : {}) } });
  console.log('Answered. Continue watching: node scripts/demo-live.ts build');
}

async function revert() {
  const id = positional[0] ?? die('revert <ticketId>');
  const t = (await api(`/tickets/${id}`)).ticket;
  if (t.state.phase !== 'merged') die(`"${t.title}" is ${t.state.phase}, not merged.`);
  confirm([`revert the merge of "${t.title}" with a revert commit in the app's clone; ${t.kind === 'docs' ? 'it is a docs ticket, so no roadmap step changes' : 'its step goes back to Ready'}`]);
  const r = await api(`/tickets/${id}/revert`, { method: 'POST', body: {} });
  console.log(`Revert: ${r.merge?.status ?? 'done'} ${r.merge?.revertCommit ?? ''}`);
}

async function off() {
  confirm(['turn Work mode OFF for "Recipe Planner" (stops its CTO, workers and reviewers; recorded as stopped)']);
  const r = await api(`/projects/${pid()}/work-mode`, { method: 'POST', body: { on: false } });
  console.log(`Work mode off; ${r.stopped ?? 0} agent(s) stopped.`);
}

// ------------------------------------------------------------------------------------------------ run the product

/** The demo's product is a static page: `npm run build:web` (setup), then a tiny Node static server for web/ (no shell, no deps). */
const STATIC_SERVER = `const http=require('node:http'),fs=require('node:fs'),path=require('node:path');`
  + `const root=path.resolve('web'),port=Number(process.env.PORT);`
  + `const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml'};`
  + `http.createServer((q,r)=>{let f=path.join(root,decodeURIComponent(new URL(q.url,'http://x').pathname));`
  + `if(!f.startsWith(root)){r.writeHead(403);return r.end();}if(fs.existsSync(f)&&fs.statSync(f).isDirectory())f=path.join(f,'index.html');`
  + `fs.readFile(f,(e,b)=>{if(e){r.writeHead(404);return r.end('not found');}r.writeHead(200,{'content-type':types[path.extname(f)]||'application/octet-stream'});r.end(b);});`
  + `}).listen(port,'127.0.0.1',()=>console.log('serving web/ on http://127.0.0.1:'+port));`;

async function run() {
  const action = positional[0] ?? die('run config | start | stop | restart | status | logs [--ticket <id>]');
  const target = flag('--ticket') ? `ticket:${flag('--ticket')}` : 'main';
  const show = (r: any) => console.log(`${r.target}: ${r.state}${r.commitSha ? ` at ${r.commitSha.slice(0, 12)}` : ''}${r.pid ? ` (pid ${r.pid})` : ''}`
    + `${r.exitCode !== null && r.exitCode !== undefined ? ` exit ${r.exitCode}` : ''}${r.signal ? ` ${r.signal}` : ''}${r.error ? ` — ${r.error}` : ''}${r.url && r.state === 'running' ? `\n  open ${r.url}` : ''}`);
  if (action === 'config') {
    const port = Number(flag('--run-port') ?? 4380);
    const config = { command: ['node', '-e', STATIC_SERVER], setup: ['npm', 'run', 'build:web'], env: { PORT: String(port) }, url: `http://127.0.0.1:${port}/`, healthUrl: `http://127.0.0.1:${port}/` };
    confirm([`set the run configuration of "${PROJECT_NAME}": setup \`npm run build:web\`, then serve web/ on ${config.url} (health check on the same address)`]);
    await api(`/projects/${pid()}/run/config`, { method: 'PUT', body: config });
    console.log('Run configuration set. Start it: node scripts/demo-live.ts run start --yes');
  } else if (action === 'status') {
    const v = await api(`/projects/${pid()}/run`);
    if (!v.config) console.log('No run configuration yet (node scripts/demo-live.ts run config --yes).');
    for (const p of v.proposals) console.log(`Proposal waiting for you (${p.proposedBy}): ${p.config.command.join(' ')} — ${p.reason}`);
    // Main, every run in progress, and the last few that ended (the server keeps one status per ticket ever run).
    const LAST = 3;
    const active = (t: any) => ['setting_up', 'starting', 'running'].includes(t.state);
    const tickets = (v.targets as any[]).filter(t => t.kind === 'ticket');
    const ended = tickets.filter(t => !active(t) && t.endedAt).sort((a, b) => b.endedAt.localeCompare(a.endedAt));
    for (const t of [...(v.targets as any[]).filter(t => t.kind === 'main'), ...tickets.filter(active), ...ended.slice(0, LAST)]) show(t);
    if (ended.length > LAST) console.log(`(${ended.length - LAST} older ticket run(s) not shown)`);
  } else if (action === 'logs') {
    const l = await api(`/projects/${pid()}/run/logs?target=${encodeURIComponent(target)}&limit=200`);
    for (const x of l.lines) console.log(`${x.stream === 'stdout' ? ' ' : x.stream === 'stderr' ? '!' : '#'} ${x.text}`);
  } else if (action === 'start' || action === 'restart' || action === 'stop') {
    confirm([`${action} ${target === 'main' ? 'main (the base branch tip in the app\'s clone)' : target} from the app's own checkout`]);
    const r = (await api(`/projects/${pid()}/run/${action}`, { method: 'POST', body: { target } })).run;
    if (action === 'stop') return show(r);
    const end = Date.now() + 10 * 60_000;
    let last = '';
    for (;;) {
      const t = (await api(`/projects/${pid()}/run`)).targets.find((x: any) => x.target === target);
      if (t.state !== last) { show(t); last = t.state; }
      if (!['setting_up', 'starting'].includes(t.state) || Date.now() > end) break;
      await new Promise(res => setTimeout(res, 1000));
    }
  } else die(`Unknown run action "${action}".`);
}

// ------------------------------------------------------------------------------------------------ main

const STEPS: Record<string, () => Promise<void>> = {
  setup, status, decisions, off, run,
  product: async () => runStage(await productStage()),
  design: async () => runStage(await designStage()),
  engineering: async () => runStage(await engineeringStage()),
  build: async () => runStage(await buildStage()),
  'approve-doc': approveDoc, 'confirm-chapter': confirmChapter, knowledge, ready, merge, answer, revert,
};
if (!step || !STEPS[step]) {
  console.log(`Usage: node scripts/demo-live.ts <${Object.keys(STEPS).join(' | ')}> [--yes]\nSee the header of this file and docs/DEMO.md.`);
  process.exit(step ? 1 : 0);
}
await STEPS[step]();
