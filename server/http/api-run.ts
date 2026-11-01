// Run the product (docs/ARCHITECTURE.md §9a): the run configuration (with its change log and agents' proposals) and
// starting, stopping and watching a target — main, or a ticket's output — from the app's own checkout.
//
//   GET    /projects/:id/run                     { config, proposals (open), targets: RunStatus[] }
//   GET    /projects/:id/run/config              { config, log }
//   PUT    /projects/:id/run/config              body: RunConfig (the whole configuration) → { config }
//   DELETE /projects/:id/run/config              clears it → { config: null }
//   GET    /projects/:id/run/proposals           { proposals } (?status=open|accepted|rejected)
//   POST   /projects/:id/run/start               { target: 'main' | 'ticket:<id>', commit?, forceSetup? } → { run }
//   POST   /projects/:id/run/stop                { target } → { run } (after it ended)
//   POST   /projects/:id/run/restart             { target, commit?, forceSetup? } → { run }
//   GET    /projects/:id/run/logs?target=&after=&limit=   { runId, lines, firstSeq, source }
//   POST   /projects/:id/run/checkout/remove     { target } → { removed }
// SSE: product_run.updated { target, run }, product_run.log { target, runId, lines }, run_config.updated.
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import type { EventBus } from '../core/events.ts';
import { RunConfigError, type RunConfigStore } from '../run/config.ts';
import { parseTarget, RunError, type ProductRunner } from '../run/runner.ts';

export function registerRunRoutes(r: Router, deps: { store: Store; bus: EventBus; configs: RunConfigStore; runner: ProductRunner; clonePath: (projectId: string) => Promise<string | undefined> }) {
  const { store, bus, configs, runner } = deps;
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'Project not found.'); return id; };
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) {
      if (e instanceof RunConfigError || e instanceof RunError) throw new HttpError(e.status, e.message);
      throw e;
    }
  };
  const opts = (body: any) => {
    if (body?.forceSetup !== undefined && typeof body.forceSetup !== 'boolean') throw new HttpError(400, 'forceSetup must be true or false.');
    return { commit: body?.commit ?? null, forceSetup: body?.forceSetup === true };
  };

  r.get('/projects/:id/run', ({ params }) => {
    const pid = project(params.id);
    return { config: configs.get(pid), proposals: configs.proposals(pid, 'open'), targets: runner.status(pid) };
  });
  r.get('/projects/:id/run/config', ({ params }) => { const pid = project(params.id); return { config: configs.get(pid), log: configs.log(pid) }; });
  r.put('/projects/:id/run/config', ({ params, body }) => wrap(() => {
    const pid = project(params.id);
    if (body === null || body === undefined) throw new HttpError(400, 'Send the run configuration (DELETE clears it).');
    const config = configs.set(pid, body, { kind: 'owner' });
    bus.emit({ type: 'run_config.updated', projectId: pid });
    return { config };
  }));
  r.delete('/projects/:id/run/config', ({ params }) => wrap(() => {
    const pid = project(params.id);
    if (configs.get(pid)) { configs.set(pid, null, { kind: 'owner' }); bus.emit({ type: 'run_config.updated', projectId: pid }); }
    return { config: null };
  }));
  r.get('/projects/:id/run/proposals', ({ params, query }) => {
    const pid = project(params.id);
    const s = query.get('status');
    return { proposals: configs.proposals(pid, s === 'open' || s === 'accepted' || s === 'rejected' ? s : undefined) };
  });
  r.post('/projects/:id/run/start', ({ params, body }) => wrap(async () => ({ run: await runner.start(project(params.id), parseTarget(body?.target), opts(body)) })));
  r.post('/projects/:id/run/stop', ({ params, body }) => wrap(async () => ({ run: await runner.stop(project(params.id), parseTarget(body?.target)) })));
  r.post('/projects/:id/run/restart', ({ params, body }) => wrap(async () => ({ run: await runner.restart(project(params.id), parseTarget(body?.target), opts(body)) })));
  r.get('/projects/:id/run/logs', ({ params, query }) => wrap(() => {
    const pid = project(params.id);
    const num = (k: string) => { const v = query.get(k); if (v === null || v === '') return undefined; const n = Number(v); if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${k} must be a whole number.`); return n; };
    return runner.logs(pid, parseTarget(query.get('target') ?? 'main'), { after: num('after'), limit: num('limit') });
  }));
  r.post('/projects/:id/run/checkout/remove', ({ params, body }) => wrap(async () => {
    const pid = project(params.id);
    return { removed: await runner.removeCheckout(pid, parseTarget(body?.target), await deps.clonePath(pid)) };
  }));
}
