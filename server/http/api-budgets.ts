// Owner budgets (usage/budgets.ts, docs/ORCHESTRATOR.md §3.6): read and change the limits, see what was spent in each
// period (explicit sums of reported usage), why Work is paused, and every change (before/after).
//
//   GET   /budgets                     global settings, all projects' spend today, each project's budget view
//   PATCH /budgets                     { daily?: { outputTokens?, costUsd? }, workStopAtPercent?, discussionStopAtPercent? }
//   GET   /budgets/log                 changes to the global settings
//   GET   /projects/:id/budget         settings, spend per period, the current check, the open pause
//   PATCH /projects/:id/budget         { daily?: { outputTokens?, costUsd? }, total?: { outputTokens?, costUsd?, reset?: true } }
//   GET   /projects/:id/budget/log     changes to the project's budget, and its pauses
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import { BudgetError, type Budgets } from '../usage/budgets.ts';

export function registerBudgetRoutes(r: Router, deps: { store: Store; budgets: Budgets }) {
  const { store, budgets } = deps;
  const wrap = <T>(fn: () => T): T => {
    try { return fn(); } catch (e) { if (e instanceof BudgetError) throw new HttpError(e.status, e.message); throw e; }
  };
  const project = (id: string) => { if (!store.project(id)) throw new HttpError(404, 'Project not found.'); return id; };
  const globalView = () => budgets.globalView();

  r.get('/budgets', () => ({
    ...globalView(),
    projects: store.projects().map(p => ({ projectId: p.id, name: p.name, icon: p.icon, color: p.color, ...budgets.view(p.id) })),
  }));
  r.patch('/budgets', ({ body }) => wrap(() => { budgets.updateGlobal(body); return globalView(); }));
  r.get('/budgets/log', () => ({ log: budgets.log('global') }));

  r.get('/projects/:id/budget', ({ params }) => budgets.view(project(params.id)));
  r.patch('/projects/:id/budget', ({ params, body }) => wrap(() => { const pid = project(params.id); budgets.updateProject(pid, body); return budgets.view(pid); }));
  r.get('/projects/:id/budget/log', ({ params }) => { const pid = project(params.id); return { log: budgets.log(pid), pauses: budgets.pauses(pid) }; });
}
