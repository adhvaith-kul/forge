// Shared pieces of the Build stage (docs/ORCHESTRATOR.md §3–4): fixed label tables mirroring server constants, token and
// time formats, the ticket progress line, the CTO's state in words, Work mode and the merge dialog. Explicit fields only.
import { useEffect, useState } from 'react';
import { attempt, setWorkMode, toast, useStore } from '../../store.ts';
import { REVIEW_ROLE_LABEL, TERMINAL_STATES, WORKER_ROLE_LABEL, type AgentBlocked, type AgentNode, type CtoView, type MergeCard, type NodeState, type ReviewRole, type Ticket, type TicketPhase, type WorkerRole } from '../../types.ts';
import { MergeCardView } from '../Merge.tsx';
import { Dialog, Switch, confirmAction } from '../../ui/index.ts';

// ------------------------------------------------------------------ fixed mappings (mirrors of server constants)

/** server/orchestrator/attempts.ts MAX_ATTEMPTS / MAX_OUTPUTS. */
export const MAX_ATTEMPTS = 2;
export const MAX_OUTPUTS = 3;
/** server/orchestrator/cto/memory.ts NOTE_MAX_CHARS / NOTE_KEY. */
export const NOTE_MAX = 2000;
export const NOTE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
/** Efforts the server accepts for the CTO (server/orchestrator/cto/service.ts updateSettings). */
export const CTO_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const STATE_LABEL: Record<NodeState, string> = {
  queued: 'Queued', starting: 'Starting', running: 'Running', waiting_input: 'Waiting for input', idle: 'Idle',
  completed: 'Completed', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
};
export const PHASE_LABEL: Record<TicketPhase, string> = {
  open: 'Open', working: 'Working', checking: 'Checking', reviewing: 'In review', cto_revision: 'CTO revising',
  awaiting_merge: 'Awaiting merge', merged: 'Merged', escalated: 'Escalated to you', cancelled: 'Cancelled',
};
export const PAUSE_LABEL = { usage_limit: 'paused: usage limit', owner_stopped: 'paused: stopped by you', waiting_for_owner: 'paused: waiting for you' } as const;
export const KIND_LABEL = { cto: 'CTO', worker: 'Worker', reviewer: 'Reviewer' } as const;

export const isTerminal = (s: NodeState) => TERMINAL_STATES.includes(s);
/** A stable empty list for store selectors (a new [] each call would re-render forever). */
export const NO_MERGES: MergeCard[] = [];
/** A reviewer added by an explicit review rule carries its role (e.g. 'designer'); it is labelled by that role. */
export const nodeLabel = (n: AgentNode) => (n.kind === 'subagent' ? n.name
  : n.kind === 'reviewer' && n.role && n.role in REVIEW_ROLE_LABEL ? REVIEW_ROLE_LABEL[n.role as ReviewRole]
    : n.kind === 'worker' && n.role && n.role in WORKER_ROLE_LABEL ? WORKER_ROLE_LABEL[n.role as WorkerRole] : KIND_LABEL[n.kind]);
export const modelOf = (n: AgentNode) => n.modelObserved ?? n.modelRequested;
export const effortOf = (n: AgentNode) => n.effortObserved ?? n.effortRequested;

export function fmtTokens(n: number) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
/** Sums the reported token fields of several nodes. */
export const sumTokens = (ns: AgentNode[]) => ns.reduce((t, n) => ({ input: t.input + n.tokens.input, output: t.output + n.tokens.output,
  cacheRead: t.cacheRead + n.tokens.cacheRead, cacheWrite: t.cacheWrite + n.tokens.cacheWrite, total: t.total + n.tokens.total }),
  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
/** All four reported numbers, for tooltips and details. */
export const tokensDetail = (t: AgentNode['tokens']) =>
  `Reported: output ${t.output.toLocaleString()} · cache read ${t.cacheRead.toLocaleString()} · cache write ${t.cacheWrite.toLocaleString()} · input ${t.input.toLocaleString()}`;
/** Output and cached tokens shown apart (cache reads re-send context and dominate the total), with every number in the tooltip. */
export function TokenCount({ tokens }: { tokens: AgentNode['tokens'] }) {
  return <span className="num" data-tip={tokensDetail(tokens)}>{fmtTokens(tokens.output)} out · {fmtTokens(tokens.cacheRead)} cached</span>;
}
export function fmtDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
/** Running time from the node's own start/end times (it stops counting when the agent finishes). */
export function elapsed(n: AgentNode, now: number): number | null {
  if (!n.startedAt) return null;
  if (isTerminal(n.state)) return n.durationMs ?? (n.endedAt ? Date.parse(n.endedAt) - Date.parse(n.startedAt) : null);
  return now - Date.parse(n.startedAt);
}
/** A clock that ticks once a second while `on` (live ages). */
export function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}


export const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function TicketProgress({ t }: { t: Ticket }) {
  const s = t.state;
  return (
    <>
      {s.attempt > 0 && <span className="num" data-tip="Attempt (of 2)">attempt {s.attempt}/{MAX_ATTEMPTS}</span>}
      {s.output > 0 && <span className="num" data-tip="Output in this attempt (of 3)">output {s.output}/{MAX_OUTPUTS}</span>}
      <span className={`tk-phase ph-${s.phase}`}>{PHASE_LABEL[s.phase]}{s.paused ? ` · ${PAUSE_LABEL[s.paused.reason]}` : ''}</span>
    </>
  );
}

// ------------------------------------------------------------------ the CTO

/** Typed blocked reasons (server/orchestrator/cto/service.ts AgentBlocked) in words. */
export const BLOCKED_LABEL: Record<AgentBlocked['reason'], string> = {
  rate_limited: 'Paused by a usage limit', usage_warning: 'Paused: usage warning', extra_usage: 'Paused: extra usage in use',
  sandbox_unavailable: 'Sandbox not running', work_mode_off: 'Off', error: 'Waiting',
};

export type CtoTone = 'off' | 'busy' | 'blocked' | 'queued' | 'idle' | 'asleep' | 'stopped';
/**
 * The CTO's state in words, from explicit server fields only. "Asleep": its session exists, the app closed the idle
 * process between wakes, Work mode is on and nothing blocks it — it resumes on the next waking event. "Stopped" only
 * when the owner or the CTO's own stop request ended its process (`root.stoppedBy`). `detail` is the box's third line.
 */
export function ctoState(cto: CtoView, workMode: boolean, root?: AgentNode): { label: string; tone: CtoTone; detail: string } {
  if (!workMode) return { label: 'Off', tone: 'off', detail: 'Work mode is off' };
  const later = cto.pendingEvents > 0 ? ` · ${cto.pendingEvents} for the next wake` : '';
  if (cto.session.busy) return { label: 'Thinking', tone: 'busy', detail: cto.wakingEvents ? `${cto.wakingEvents} queued` : 'working on a turn' };
  if (cto.blocked && cto.blocked.reason !== 'work_mode_off' && (cto.wakingEvents > 0 || cto.blocked.reason !== 'error')) return { label: BLOCKED_LABEL[cto.blocked.reason], tone: 'blocked', detail: cto.blocked.detail };
  if (cto.wakingEvents > 0) return { label: `${cto.wakingEvents} queued`, tone: 'queued', detail: 'wakes within seconds' };
  // Information that waits for the next wake (it never starts a turn on its own).
  if (cto.session.running) return { label: 'Idle', tone: 'idle', detail: `session open${later}` };
  if (!cto.session.sessionId) return { label: 'Not started', tone: 'stopped', detail: 'starts on your first message' };
  if (root?.stoppedBy === 'owner' || root?.stoppedBy === 'cto') return { label: root.stoppedBy === 'owner' ? 'Stopped by you' : 'Stopped', tone: 'stopped', detail: 'resumes on the next event' };
  return { label: 'Asleep', tone: 'asleep', detail: `wakes on events · ${cto.pendingEvents} queued` };
}

/** The ticket's undecided merge candidate, as a dialog (from Needs you). */
export function MergeDialog({ ticketId, onClose }: { ticketId: string; onClose: () => void }) {
  const m = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId && ['awaiting_owner', 'ready_to_merge', 'merging'].includes(x.status)));
  const last = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId));
  const shown = m ?? last;
  return (
    <Dialog title="Merge" onClose={onClose} size="lg">
      {shown ? <MergeCardView m={shown} /> : <p className="hint">This ticket has no merge candidate.</p>}
    </Dialog>
  );
}

export async function toggleWorkMode(on: boolean, running: number) {
  if (!on && running > 0 && !(await confirmAction({
    title: 'Turn off Work mode?', confirmLabel: 'Turn off and stop agents', danger: true,
    body: `${running} running agent${running === 1 ? '' : 's'} will be stopped. Stopped agents are recorded as stopped, not failed; tickets keep their place.`,
  }))) return;
  const res = await attempt(() => setWorkMode(on));
  if (res) toast(on ? 'Work mode on' : `Work mode off${res.stopped ? ` · stopped ${res.stopped}` : ''}`, 'info');
}

export function WorkModeSwitch({ on, running }: { on: boolean; running: number }) {
  return (
    <div className="work-mode">
      <Switch checked={on} onChange={e => void toggleWorkMode(e.target.checked, running)} label={`Work mode ${on ? 'on' : 'off'}`}
        description={on ? 'The CTO takes your messages, cuts tickets from Ready roadmap items and starts workers and reviewers on your Claude and ChatGPT plans.'
          : 'Nothing runs. Turning it on lets the CTO take your messages and start agents on your plans.'} />
    </div>
  );
}
