// The welcome card of an empty chapter (docs/DESIGN.md → Empty states): the accounts line (C3) shows each account this
// chat's agents use, from the server's provider status, only while one of them isn't ready; it links to Settings ›
// Accounts, and the banner above the chat leaves those accounts out while the card says it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f: string) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');

test('the accounts line renders only while an account the chat\'s agents use is not ready, and opens Settings › Accounts', () => {
  const room = read('components/RoomConversation.tsx');
  const line = room.slice(room.indexOf('export function AccountsLine'), room.indexOf('\n}\n', room.indexOf('export function AccountsLine')));
  assert.match(line, /const used = \[\.\.\.new Set\(people\.map\(p => p\.provider\)\)\];/, 'only the providers of this chat\'s agents');
  assert.match(line, /if \(!rows\.some\(p => !p\.ready\)\) return null;/, 'nothing while every account is ready');
  assert.match(line, /p\.ready \? <span className="welcome-account-ready">Ready<\/span>/);
  assert.match(line, /onClick=\{\(\) => openSettings\('accounts'\)\}[^]*?>Sign in<\/LinkButton>/);
  // Both welcome cards carry it.
  assert.match(room, /function Welcome[^]*?<AccountsLine people=\{people\} \/>/);
  assert.match(read('components/Spec.tsx'), /export function DefineWelcome[^]*?<AccountsLine people=\{room\.participants\.filter\(p => p\.active\)\} \/>/);
  // One place to say it: in an empty chapter the banner leaves the not-ready accounts to the card.
  assert.match(room, /<ProviderBanner view=\{view\} people=\{activePeople\} onProviders=\{onProviders\} accountsInCard=\{empty\} \/>/);
  assert.match(room, /const down = accountsInCard \? \[\] : providers\.filter\(p => used\.includes\(p\.provider\) && !p\.ready\);/);
});
