// Revokes the ChatGPT connection and forgets the issued client registration, so the next
// "Sign in with ChatGPT" registers the app again under its current name.
// Usage: node scripts/reset-chatgpt-registration.ts --yes
import { loadConfig } from '../server/config.ts';
import { defaultSecretStore } from '../server/secrets/store.ts';
import { SiwcAuth, SECRET_KEYS } from '../server/providers/siwc/oauth.ts';

if (!process.argv.includes('--yes')) { console.log('Refusing to reset without --yes.'); process.exit(1); }
const config = loadConfig();
const secrets = defaultSecretStore(config.dataDir);
const auth = new SiwcAuth({ secrets, appName: 'Assembly Line', oauthPort: config.oauthPort });
const before = await auth.status();
if (before.signedIn) {
  const { revoked } = await auth.signOut();
  console.log(revoked ? 'Signed out; OpenAI confirmed the refresh token was revoked.' : 'Signed out locally; OpenAI did not confirm revocation.');
} else {
  console.log('Not signed in.');
}
// signOut keeps the issued client id on purpose; remove it so the next sign-in registers afresh.
await secrets.delete(SECRET_KEYS.clientId);
await secrets.delete(SECRET_KEYS.account);
const after = await auth.status();
console.log(`registered=${after.registered} signedIn=${after.signedIn}`);
process.exit(0);
