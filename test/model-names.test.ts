// Friendly model names (docs/DESIGN.md → Agents): the provider catalog's display name for the exact model id; the raw id
// otherwise (no catalog yet, the id isn't listed, or no name), never a reworded id. The raw id goes in the tooltip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelInfo, modelName, modelTakesImages } from '../web/src/modelNames.ts';
import type { ModelCatalog } from '../web/src/types.ts';

const web = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const catalog: ModelCatalog = { provider: 'claude-cli', source: 'provider', fetchedAt: '2026-11-03T00:00:00Z', models: [
  { id: 'claude-opus-4-5', displayName: 'Claude Opus 4.5', imageInput: true },
  { id: 'gpt-5', displayName: 'GPT-5', imageInput: false },
  { id: 'no-name', displayName: '' },
] };

test('the display name is looked up by exact id', () => {
  assert.equal(modelName(catalog, 'claude-opus-4-5'), 'Claude Opus 4.5');
  assert.equal(modelName(catalog, 'gpt-5'), 'GPT-5');
  assert.equal(modelInfo(catalog, 'gpt-5')?.id, 'gpt-5');
});

test('fallback: the raw id, unchanged, when the catalog is not loaded, lacks the id or has no name', () => {
  assert.equal(modelName(undefined, 'claude-opus-4-5'), 'claude-opus-4-5', 'catalog not loaded yet');
  assert.equal(modelName(catalog, 'claude-opus-4-5-20251101'), 'claude-opus-4-5-20251101', 'a dated id is a different id (no prefix match)');
  assert.equal(modelName(catalog, 'CLAUDE-OPUS-4-5'), 'CLAUDE-OPUS-4-5', 'no case folding');
  assert.equal(modelName(catalog, 'no-name'), 'no-name', 'an empty display name');
  assert.equal(modelName(catalog, 'gpt-6-preview'), 'gpt-6-preview', 'never prettified');
});

test('image input is what the catalog reports, else unknown', () => {
  assert.equal(modelTakesImages(catalog, 'claude-opus-4-5'), true);
  assert.equal(modelTakesImages(catalog, 'gpt-5'), false);
  assert.equal(modelTakesImages(catalog, 'no-name'), undefined);
  assert.equal(modelTakesImages(undefined, 'gpt-5'), undefined);
});

test('agent rows, chat settings and message name lines show models through ModelName (raw id in the tooltip)', () => {
  const src = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
  assert.match(src('components/RoomConversation.tsx'), /providerLabel\(p\.provider\)\} · <ModelName provider=\{p\.provider\} id=\{model\} \/>/);
  assert.match(src('components/Dialogs.tsx'), /Chat default: <ModelName provider=\{p\.provider\} id=\{p\.model\} \/>/);
  assert.match(src('components/MessageItem.tsx'), /<ModelName provider=\{p\.provider\} id=\{model\} tip="Model that produced this reply" \/>/);
  assert.match(src('components/ModelName.tsx'), /data-tip=\{text\}/);
});

test('Reviews, the Agents table and chart, and every model select show the friendly name with the id beside it (ink-3)', () => {
  const src = (f: string) => fs.readFileSync(path.join(web, f), 'utf8');
  const ticket = src('components/build/TicketView.tsx');
  assert.doesNotMatch(ticket, /<span className="hint">\{r\.model\}<\/span>/, 'no raw reviewer model in the Reviews tab');
  assert.equal((ticket.match(/<ModelName provider=/g) ?? []).length, 2, 'the Reviews tab and the timeline name reviewer models');
  assert.match(src('components/build/Team.tsx'), /model: <ModelName provider="claude-cli" id=\{cto\.settings\.model\} \/>/);
  assert.match(src('components/build/Team.tsx'), /model: model \? <ModelName provider=\{providerOf\(n\)\} id=\{model\} \/> : '—'/);
  assert.match(src('components/build/TeamChart.tsx'), /<ModelName provider="claude-cli" id=\{cto\.settings\.model\} \/>/);
  // The model picker (Settings › Defaults, chat settings) shows "Name · id" in every layout, as Build settings' selects do.
  assert.match(src('components/Dialogs.tsx'), /<Select label="Model" [^>]*\n\s*showSecondary mono\n/);
  assert.match(src('ui/ui.css'), /\.select-trigger\.mono-secondary \.select-secondary \{[^}]*color: var\(--ink-3\)/);
});
