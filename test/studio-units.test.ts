import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContextEngine } from '#context';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest, type RuntimeTurnResult } from '#runtime';
import type { ProviderKind } from '#shared';
import { openDatabase, Store, type Db } from '#store';
import { StudioService } from '#studio';

// A model's answer is applied as one unit: all of what it writes, or nothing.

const OPTIONS = [
  { id: 'a', label: 'A', consequence: 'a' },
  { id: 'b', label: 'B', consequence: 'b' },
];

/** The simulator, with answers that make every call write all it can; `answered` runs when the model has answered. */
class Scripted implements RuntimeRegistry {
  private readonly families = new DefaultRuntimeRegistry();
  private readonly fake = new FakeRuntime();
  answered: () => void = () => {};
  detectProviders() {
    return this.families.detectProviders();
  }
  tierOf() {
    return 'owned' as const;
  }
  familyOf(provider: ProviderKind) {
    return this.families.familyOf(provider);
  }
  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const result = await this.fake.runTurn(req);
    const answer = JSON.parse(result.text.replace(/^```json|```$/g, '')) as Record<string, unknown>;
    if ('openQuestions' in answer) answer.openQuestions = [{ id: 'q', question: `Which one? ${crypto.randomUUID()}`, why: 'w', options: OPTIONS }];
    if ('specMarkdown' in answer) answer.specMarkdown = `${String(answer.specMarkdown)}\n\n${crypto.randomUUID()}`;
    if ('decisions' in answer) Object.assign(answer, { couplingStatus: 'coupled', couplingRisks: ['r'], decisions: [{ id: 'd', question: 'Fork?', options: OPTIONS }] });
    if ('matrixType' in answer) answer.matrixType = 'coupled';
    this.answered();
    return { ...result, text: JSON.stringify(answer), provider: req.provider, family: this.familyOf(req.provider) };
  }
}

function setup() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-units-'));
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const runtime = new Scripted();
  const events: Array<{ kind: string; inTransaction: boolean }> = [];
  const note = (kind: string) => () => void events.push({ kind, inTransaction: db.isTransaction });
  const studio = new StudioService({
    store,
    runtime,
    context: new ContextEngine(store),
    hooks: {
      onMessage: note('message'),
      onInitiativeUpdated: note('initiative'),
      onBlueprintUpdated: note('blueprint'),
      onInboxUpdated: note('inbox'),
      onContextUpdated: note('context'),
    },
  });
  const project = store.createProject({
    name: 'Units',
    repoPath: repo,
    settings: {
      roles: {
        pm: { provider: 'pi-anthropic', model: 'claude-sonnet-4-6' },
        architect: { provider: 'pi-anthropic', model: 'claude-opus-4-6' },
        reviewer: { provider: 'pi-openai', model: 'gpt-5.3' },
      },
    },
  });
  const { id } = studio.createInitiative({ projectId: project.id, title: 'Usage export', intent: 'Export usage.' });
  return { db, store, studio, runtime, events, project, id, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

/** Every row of every table, search indexes included. */
function everything(db: Db): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'obs_events' ORDER BY name").all() as Array<{ name: string }>;
  return JSON.stringify(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]), (_k, v: unknown) => (v instanceof Uint8Array ? [...v] : v));
}

/** What was spent is not part of an answer: every call that answered is recorded, whatever becomes of the answer. */
const spent = (db: Db) => Number((db.prepare('SELECT COUNT(*) AS n FROM obs_events').get() as { n: number }).n);

const WRITES = ['updateInitiative', 'upsertBlueprintDoc', 'createInboxItem', 'resolveInboxItem', 'appendStudioMessage', 'addContextItem'] as const;
type Write = (typeof WRITES)[number];

/** Runs `hit` after every call of a store write; returns how to undo it. */
function spy(store: Store, name: Write, hit: () => void): () => void {
  const target = store as unknown as Record<string, (...args: unknown[]) => unknown>;
  const original = target[name]!;
  target[name] = (...args) => {
    const result = original.apply(store, args);
    hit();
    return result;
  };
  return () => {
    delete target[name];
  };
}

const CALLS: Array<{
  name: string;
  writes: Write[];
  events: string[];
  /** What the call supersedes. */
  prepare?: (s: StudioService, id: string) => Promise<unknown>;
  run: (s: StudioService, id: string) => Promise<unknown>;
}> = [
  {
    name: 'Scope',
    writes: ['updateInitiative', 'createInboxItem', 'resolveInboxItem', 'appendStudioMessage', 'addContextItem'],
    events: ['context', 'inbox', 'initiative', 'message'],
    run: (s, id) => s.draftScope(id),
  },
  {
    name: 'Architecture',
    writes: ['updateInitiative', 'upsertBlueprintDoc', 'resolveInboxItem', 'appendStudioMessage', 'addContextItem'],
    events: ['blueprint', 'context', 'inbox', 'initiative', 'message'],
    prepare: (s, id) => s.runSecondOpinion(id),
    run: (s, id) => s.draftArchitecture(id),
  },
  {
    name: 'Second Opinion',
    writes: ['updateInitiative', 'createInboxItem', 'resolveInboxItem', 'appendStudioMessage', 'addContextItem'],
    events: ['context', 'inbox', 'initiative', 'message'],
    run: (s, id) => s.runSecondOpinion(id),
  },
  {
    name: 'Deepen',
    writes: ['updateInitiative', 'appendStudioMessage', 'addContextItem'],
    events: ['context', 'initiative', 'message'],
    run: (s, id) => s.runDeepenPass(id),
  },
  {
    name: 'Challenge',
    writes: ['updateInitiative', 'createInboxItem'],
    events: ['inbox', 'initiative'],
    run: (s, id) => s.runChallengePass(id),
  },
];

for (const call of CALLS) {
  test(`${call.name}: a failure at any write leaves nothing of the answer, and nothing is announced`, async () => {
    const { db, store, studio, runtime, events, id, cleanup } = setup();
    try {
      await studio.draftScope(id);
      await studio.draftArchitecture(id, { secondOpinion: true });
      for (const write of call.writes) {
        await call.prepare?.(studio, id);
        // As it was when the model had answered: what comes before that (the session) is not part of the answer.
        let before = '';
        runtime.answered = () => {
          before = everything(db);
          events.length = 0;
        };
        const rolled = new Error('failed write');
        for (const nth of [1, 2, 3]) {
          let calls = 0;
          const cost = spent(db);
          const restore = spy(store, write, () => {
            calls += 1;
            if (calls === nth) throw rolled;
          });
          try {
            await call.run(studio, id);
            // Fewer calls than that: it went through, which is the next state to fail in.
            assert.ok(nth > 1, `${write} is called`);
            break;
          } catch (err) {
            assert.equal(err, rolled);
            assert.equal(everything(db), before, `${write} #${nth}`);
            assert.deepEqual(events, [], `${write} #${nth}`);
            assert.equal(spent(db), cost + 1, `${write} #${nth}: the call is paid for`);
          } finally {
            restore();
          }
        }
      }
      assert.equal(db.isTransaction, false);
      // And the plan is free again.
      await call.run(studio, id);
    } finally {
      cleanup();
    }
  });

  test(`${call.name}: its events go out once, after the commit, when everything is there`, async () => {
    const { store, studio, runtime, events, id, cleanup } = setup();
    try {
      await studio.draftScope(id);
      await studio.draftArchitecture(id, { secondOpinion: true });
      runtime.answered = () => void (events.length = 0);
      const answer = (await call.run(studio, id)) as { initiative: { planRevision: string } };
      assert.ok(events.every((e) => !e.inTransaction), JSON.stringify(events));
      assert.deepEqual([...events.map((e) => e.kind)].sort(), call.events);
      assert.equal(answer.initiative.planRevision, store.getInitiative(id)!.planRevision);
    } finally {
      cleanup();
    }
  });
}

test('an answer that cannot be read leaves nothing either', async () => {
  const { db, studio, runtime, events, id, cleanup } = setup();
  try {
    let before = '';
    const run = runtime.runTurn.bind(runtime);
    runtime.runTurn = async (req) => {
      const result = await run(req);
      before = everything(db);
      events.length = 0;
      return { ...result, text: 'not JSON' };
    };
    for (const call of [() => studio.draftScope(id), () => studio.draftArchitecture(id), () => studio.runDeepenPass(id), () => studio.runChallengePass(id)]) {
      const cost = spent(db);
      await assert.rejects(call());
      assert.equal(spent(db), cost + 1, 'the call is paid for');
      assert.equal(everything(db), before);
      assert.deepEqual(events, []);
    }
  } finally {
    cleanup();
  }
});
