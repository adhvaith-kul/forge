// Live contract test for Sign in with ChatGPT plan usage. Skipped unless FO_LIVE=1.
//   npm run test:live            (or: FO_LIVE=1 node --test test/live/chatgpt.live.ts)
// Interactive: prints the authorize URL (and opens it on macOS) if not yet signed in.
// Uses the app's real SecretStore (Keychain on macOS) and data dir, consumes a small amount
// of ChatGPT plan usage (one tiny turn plus one probe request per effort value).
// Never prints tokens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { loadConfig } from '../../server/config.ts';
import { defaultSecretStore } from '../../server/secrets/store.ts';
import { SiwcAuth } from '../../server/providers/siwc/oauth.ts';
import { ChatGptAdapter, jsonFileCapabilities } from '../../server/providers/siwc/adapter.ts';
import type { TurnEvent } from '../../server/providers/types.ts';

const LIVE = process.env.FO_LIVE === '1';

test('ChatGPT (SIWC) live: sign in, list models, one turn, probe effort', { skip: !LIVE && 'set FO_LIVE=1 to run', timeout: 10 * 60 * 1000 }, async () => {
  const config = loadConfig();
  const auth = new SiwcAuth({ secrets: defaultSecretStore(config.dataDir), oauthPort: config.oauthPort, appName: 'Founders Office' });
  const adapter = new ChatGptAdapter({ auth, capabilities: jsonFileCapabilities(config.dataDir) });
  try {
    let st = await auth.status();
    if (!st.signedIn || !st.scopesOk) {
      const { authorizeUrl, completion } = await auth.beginSignIn({ forceConsent: st.signedIn && !st.scopesOk });
      console.log(`\nOpen this URL to sign in with ChatGPT (waiting up to 5 minutes):\n\n${authorizeUrl}\n`);
      if (process.platform === 'darwin') execFile('open', [authorizeUrl], () => undefined);
      const result = await completion;
      console.log(`sign-in result: ${result.status}`);
      assert.equal(result.status, 'signed_in');
      st = await auth.status();
    }
    console.log(`signed in as ${st.email ?? '(no email)'} plan=${st.plan ?? '(unknown)'} scopesOk=${st.scopesOk}`);
    assert.ok(st.scopesOk, 'chatgpt.tokens.use.direct must be granted');

    const catalog = await adapter.listModels({ refresh: true });
    console.log(`models (${catalog.fetchedAt}):`);
    for (const m of catalog.models) console.log(`  ${m.id}  "${m.displayName}"`);
    assert.ok(catalog.models.length > 0, 'account lists at least one model');

    const model = process.env.FO_LIVE_MODEL ?? catalog.models.at(-1)!.id;
    console.log(`turn with ${model}`);
    const events: TurnEvent[] = [];
    for await (const ev of adapter.runTurn({
      sessionKey: 'live-test', model,
      instructions: 'You are a terse test responder.',
      input: [{ role: 'user', text: 'Reply with exactly: Plan usage works.' }],
    })) {
      events.push(ev);
      if (ev.type === 'text') process.stdout.write(ev.delta);
    }
    process.stdout.write('\n');
    const last = events.at(-1)!;
    console.log('model:', JSON.stringify(events.find((e) => e.type === 'model')));
    console.log('usage:', JSON.stringify(events.find((e) => e.type === 'usage')));
    console.log('limits:', JSON.stringify(events.filter((e) => e.type === 'limits')));
    assert.equal(last.type, 'done', JSON.stringify(last));

    console.log(`probing reasoning effort for ${model} ...`);
    const caps = await adapter.probeEffort(model);
    console.log('capabilities:', JSON.stringify(caps));
  } finally {
    await adapter.shutdown();
    await auth.shutdown();
  }
});
