// Fake `claude` for the plan-limits reader: answers initialize and get_usage; records anything else it receives.
// Env: FAKE_USAGE_LOG (appends each received message), FAKE_USAGE_MODE = ok | error.
import fs from 'node:fs';
import readline from 'node:readline';

const log = (o: unknown) => { if (process.env.FAKE_USAGE_LOG) fs.appendFileSync(process.env.FAKE_USAGE_LOG, JSON.stringify(o) + '\n'); };
log({ argv: process.argv.slice(2) });
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
const USAGE = {
  subscription_type: 'max', rate_limits_available: true,
  rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 3, resets_at: '2026-10-30T20:19:59.670184+00:00', severity: 'normal', is_active: false, scope: null },
      { kind: 'weekly_all', group: 'weekly', percent: 22, resets_at: '2026-11-01T10:59:59.670205+00:00', severity: 'normal', is_active: true, scope: null },
    ],
    extra_usage: { is_enabled: false, user_disabled: true },
  },
  behaviors: null,
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  log(m);
  if (m.type !== 'control_request') return;
  const st = m.request.subtype;
  if (st === 'initialize') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { account: { apiProvider: 'firstParty' } } } });
  else if (st === 'get_usage') out({ type: 'control_response', response: process.env.FAKE_USAGE_MODE === 'error'
    ? { subtype: 'error', request_id: m.request_id, error: 'get_usage is not supported in this context' }
    : { subtype: 'success', request_id: m.request_id, response: USAGE } });
});
