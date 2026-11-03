import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadSkills, parseFrontmatter, skillTools, explicitSkills } from '../server/skills/loader.ts';
import { setup, lastUserText } from './helpers.ts';
import { Engine } from '../server/core/engine.ts';
import { skillContent } from '../server/skills/loader.ts';
import { outputText } from '../server/core/tools.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('built-in skills load and follow the Agent Skills naming rules', () => {
  const { skills, warnings } = loadSkills([{ path: path.join(ROOT, 'skills'), origin: 'builtin' }]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(skills.map(s => s.name), ['architecture-review', 'critical-review', 'product-discovery', 'security-review', 'spec-finalization']);
  for (const s of skills) assert.ok(s.description.length > 40 && s.description.length <= 1024);
});

test('frontmatter: quoted values, folded blocks and metadata maps', () => {
  const { data, body } = parseFrontmatter('---\nname: x-y\ndescription: >\n  first line\n  second line\nmetadata:\n  author: me\n  version: "2"\n---\n# Body\n');
  assert.equal(data.description, 'first line second line');
  assert.deepEqual(data.metadata, { author: 'me', version: '2' });
  assert.equal(body.trim(), '# Body');
});

test('user skills override built-ins; invalid ones are skipped with a warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-skills-'));
  fs.mkdirSync(path.join(dir, 'critical-review'));
  fs.writeFileSync(path.join(dir, 'critical-review', 'SKILL.md'), '---\nname: critical-review\ndescription: My own stricter critical review process for decisions.\n---\nBe harsh.');
  fs.mkdirSync(path.join(dir, 'Bad_Name'));
  fs.writeFileSync(path.join(dir, 'Bad_Name', 'SKILL.md'), '---\nname: Bad_Name\ndescription: nope\n---\n');
  const { skills, warnings } = loadSkills([{ path: path.join(ROOT, 'skills'), origin: 'builtin' }, { path: dir, origin: 'user' }]);
  const cr = skills.find(s => s.name === 'critical-review')!;
  assert.equal(cr.origin, 'user');
  assert.equal(cr.body, 'Be harsh.');
  assert.ok(warnings.some(w => w.includes('Bad_Name')));
});

test('progressive disclosure: catalog in the tool description, body only on activation', async () => {
  const { skills } = loadSkills([{ path: path.join(ROOT, 'skills'), origin: 'builtin' }]);
  const [activate] = skillTools(() => skills);
  assert.match(activate.spec.description, /architecture-review: Review a proposed design/);
  assert.doesNotMatch(activate.spec.description, /Review checklist/);
  const out = outputText(await activate.run({ name: 'architecture-review' }, {} as never));
  assert.match(out, /^<skill_content name="architecture-review">[\s\S]*Review checklist/);
  assert.deepEqual((activate.spec.parameters as any).properties.name.enum, skills.map(s => s.name));
});

test('owner /skill-name injects that skill into the addressed model\'s turn only', async () => {
  const { skills } = loadSkills([{ path: path.join(ROOT, 'skills'), origin: 'builtin' }]);
  assert.deepEqual(explicitSkills('/critical-review please look again', skills).map(s => s.name), ['critical-review']);
  const t = setup();
  const engine = new Engine(t.store, t.bus, [t.gptP, t.claudeP], {
    expandSkills: text => explicitSkills(text, skills).map(skillContent).join('\n') || undefined,
  });
  engine.postOwnerMessage({ discussionId: t.discussion.id, text: '@Claude /critical-review is the event store justified?' });
  await engine.waitIdle(t.discussion.id);
  engine.postOwnerMessage({ discussionId: t.discussion.id, text: '@Claude thanks' });
  await engine.waitIdle(t.discussion.id);
  const [first, second] = t.calls(t.claude);
  assert.match(lastUserText(first), /<skill_content name="critical-review">/);
  assert.doesNotMatch(lastUserText(second), /skill_content/);
});
