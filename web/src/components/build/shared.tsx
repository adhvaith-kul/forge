// Shared pieces of the Build stage (docs/ORCHESTRATOR.md §3–4): fixed label tables mirroring server constants, token and
// time formats, the ticket progress line, the CTO's state in words, Work mode and the merge dialog. Explicit fields only.
import { useEffect, useState } from 'react';
import { attempt, openTicket, setWorkMode, toast, toastUndo, useStore } from '../../store.ts';
import { REVIEW_ROLE_LABEL, TERMINAL_STATES, WORKER_ROLE_LABEL, type AgentNode, type MergeCard, type NodeState, type PauseReason, type ReviewRole, type Ticket, type TicketPhase, type WorkerRole } from '../../types.ts';
import { MergeCardView } from '../Merge.tsx';
import { EFFORT_LABEL } from '../../lib.ts';
import { Button, Dialog, EmptyState, LinkButton } from '../../ui/index.ts';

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
export const PAUSE_LABEL: Record<PauseReason, string> = {
  usage_limit: 'paused: usage limit', budget_exhausted: 'paused: budget reached', owner_stopped: 'paused: stopped by you',
  waiting_for_owner: 'paused: waiting for you', review_failed: 'paused: review could not finish',
};
export const KIND_LABEL = { cto: 'CTO', worker: 'Worker', reviewer: 'Reviewer' } as const;

export const isTerminal = (s: NodeState) => TERMINAL_STATES.includes(s);
/** A stable empty list for store selectors (a new [] each call would re-render forever). */
export const NO_MERGES: MergeCard[] = [];
/** A reviewer added by an explicit review rule carries its role (e.g. 'designer'); it is labelled by that role. */
export const nodeLabel = (n: AgentNode) => (n.kind === 'subagent' ? n.name
  : n.kind === 'reviewer' && n.role && n.role in REVIEW_ROLE_LABEL ? REVIEW_ROLE_LABEL[n.role as ReviewRole]
    : n.kind === 'worker' && n.role && n.role in WORKER_ROLE_LABEL ? WORKER_ROLE_LABEL[n.role as WorkerRole] : KIND_LABEL[n.kind]);
export const modelOf = (n: AgentNode) => n.modelObserved ?? n.modelRequested;
/** The provider whose catalog names an agent's model (ModelName): Claude Code agents use Claude's, Codex agents ChatGPT's. */
export const providerOf = (n: Pick<AgentNode, 'harness'>) => (n.harness === 'claude_code' ? 'claude-cli' : 'chatgpt');
export const effortOf = (n: AgentNode) => n.effortObserved ?? n.effortRequested;
/**
 * The effort to show for an agent: the set or observed one; else the model's default exactly as its harness reported it
 * ("low (default)"); else "not reported". `short` is for the chart's boxes.
 */
export function effortShown(n: AgentNode, short: Record<string, string>): { text: string | null; long: string } {
  const set = effortOf(n);
  if (set) return { text: short[set] ?? set, long: `${EFFORT_LABEL[set] ?? set} effort` };
  const d = n.effortDefault;
  if (d?.value) return { text: `${short[d.value] ?? d.value} (default)`, long: `${EFFORT_LABEL[d.value] ?? d.value} effort — the model's default, as ${d.source} reports it` };
  return { text: null, long: "the model's default effort (not reported)" };
}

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
      {s.attempt > 0 && <span className="num" data-tip="Attempt, out of 2">attempt {s.attempt}/{MAX_ATTEMPTS}</span>}
      {s.output > 0 && <span className="num" data-tip="Output in this attempt, out of 3">output {s.output}/{MAX_OUTPUTS}</span>}
      <span className={`tk-phase ph-${s.phase}`}>{PHASE_LABEL[s.phase]}{s.paused ? ` · ${PAUSE_LABEL[s.paused.reason]}` : ''}</span>
    </>
  );
}

// ------------------------------------------------------------------ the CTO

export { BLOCKED_LABEL, ctoState, type CtoTone } from '../../teamModel.ts';

/** The ticket's undecided merge candidate, as a dialog (from Needs you). */
export function MergeDialog({ ticketId, onClose }: { ticketId: string; onClose: () => void }) {
  const m = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId && ['awaiting_owner', 'ready_to_merge', 'merging'].includes(x.status)));
  const last = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId));
  const shown = m ?? last;
  return (
    <Dialog title="Merge" onClose={onClose} size="lg">
      {shown ? <MergeCardView m={shown} /> : <p className="hint">This ticket has no merge candidate.</p>}
      {/* The full review (the diff, every required reviewer, the log) is the ticket in Build › Tickets. */}
      <div className="row"><span className="spacer" /><LinkButton size="sm" onClick={() => { onClose(); openTicket(ticketId); }}>Open the ticket with its changes</LinkButton></div>
    </Dialog>
  );
}

/**
 * Build's and the CTO's empty state while Work mode is off (explicit: the project's workMode): it says so first, then
 * what starts once it is on, with Turn on (the header's switch, here where the owner is looking).
 */
export function WorkModeOff({ then, className }: { then: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  const on = async () => { setBusy(true); await toggleWorkMode(true); setBusy(false); };
  return (
    <EmptyState inline className={className} title="Work mode is off"
      action={<Button size="sm" variant="primary" loading={busy} onClick={() => void on()}>Turn on</Button>}>{then}</EmptyState>
  );
}

/**
 * The Work mode switch. Turning it off acts at once, with Undo in its toast for UNDO_WINDOW_MS (Linear's and Gmail's
 * pattern; Undo replaced the confirm): Undo turns it back on, and the CTO resumes from the tickets' recorded state.
 */
export async function toggleWorkMode(on: boolean) {
  const res = await attempt(() => setWorkMode(on));
  if (!res) return;
  if (on) { toast('Work mode on', 'info'); return; }
  toastUndo(`Work mode off${res.stopped ? ` · ${res.stopped} agent${res.stopped === 1 ? '' : 's'} stopped` : ''}`, async () => {
    await setWorkMode(true);
    toast('Work mode on', 'info');
  });
}

