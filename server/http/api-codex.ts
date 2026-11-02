// The app's own Codex profile for agents (orchestrator/codexProfile.ts; Settings › Accounts › Codex for agents).
// Status comes from `codex login status` run against the app's CODEX_HOME; sign-in runs `codex login` there (the CLI
// opens the browser and the owner finishes it); sign-out runs `codex logout` there. The owner's ~/.codex is never touched.
import { HttpError, type Router } from './server.ts';
import type { CodexProfile } from '../orchestrator/codexProfile.ts';

export function registerCodexProfileRoutes(r: Router, d: { profile: CodexProfile; changed: () => void }) {
  r.get('/codex-agents', () => d.profile.status());
  r.post('/codex-agents/login', async () => {
    const s = await d.profile.status();
    if (s.state === 'signed_in') throw new HttpError(409, 'Codex for agents is already signed in.');
    if (s.state === 'cli_missing') throw new HttpError(409, 'The Codex CLI was not found. Install Codex first.');
    d.profile.startLogin();
    d.changed();
    return d.profile.status();
  });
  r.delete('/codex-agents/login', async () => { d.profile.cancelLogin(); return d.profile.status(); });
  r.post('/codex-agents/logout', async () => {
    try { const s = await d.profile.signOut(); d.changed(); return s; }
    catch (e) { throw new HttpError(409, (e as Error).message); }
  });
}
