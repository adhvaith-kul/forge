// Build › Team: one ticket in the side pane (docs/ORCHESTRATOR.md §4.3). Its pipeline, roadmap item, spec and design
// links and the main action; the acceptance criteria with the QA test covering each; every attempt › output with its
// commit, checks, and each review's verdict and findings; the merge card; the branch and the CTO's instructions.
// Explicit records only (GET /tickets/:id; the ticket's `latest`, `waitingQuestion`, `mergeReasons`, `item`).
import { useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { openSpecLink, openStage, selectRoadmapItem, selectWorkNode, toast, useStore } from '../../store.ts';
import type { Attempt, OutputTimelineEntry, QaRunView, Ticket, TicketDetail } from '../../types.ts';
import { timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import { MergeCardView } from '../Merge.tsx';
import { Button, LinkButton, MetaLine, PhasePipeline, SectionHeader, StateGlyph, Tag, cx } from '../../ui/index.ts';
import { CommitHash } from '../CommitHash.tsx';
import { MAX_ATTEMPTS, MAX_OUTPUTS, PAUSE_LABEL, PHASE_LABEL } from './shared.tsx';
import { Badges } from './TeamChart.tsx';
import { PIPELINE_STEPS, reviewerTitle, pipelineOf, ticketActionOf, ticketBadges } from '../../teamModel.ts';

const STAGE_LABEL: Record<string, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build', done: 'Done', dropped: 'Dropped' };
const CHECK_WORD: Record<string, string> = { passed: 'passed', failed: 'failed', running: 'running', not_configured: 'not configured', cancelled: 'cancelled' };
const VERDICT_WORD = { approve: 'approved', request_changes: 'changes requested', failed: 'review failed', pending: 'reviewing' } as const;

/** The pane's title line (in the SidePane header). */
export function TicketPaneTitle({ t }: { t: Ticket }) {
  return (
    <span className="pane-title">
      <StateGlyph state={t.state.phase === 'merged' ? 'done' : t.state.phase === 'cancelled' ? 'stopped' : ticketActionOf(t) ? 'attention' : 'running'} />
      <span className="pane-title-text" data-tip={t.title}>{t.title}</span>
      <Tag>{t.kind === 'docs' ? 'docs' : 'step'}</Tag>
    </span>
  );
}

export function TicketPane({ t, onMerge, onAnswer }: { t: Ticket; onMerge: (ticketId: string) => void; onAnswer: () => void }) {
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const merges = useStore(s => s.work?.merges?.merges);
  // Re-read the ticket's records whenever the ticket changes (ticket.updated refreshes the list's copy).
  const stamp = `${t.updatedAt}|${t.latest?.checks}|${t.latest?.reviews.map(r => r.verdict).join()}|${t.latest?.mergeStatus}`;
  useEffect(() => {
    let live = true;
    api.ticket(t.id).then(d => { if (live) setDetail(d); }).catch(e => toast((e as Error).message));
    return () => { live = false; };
  }, [t.id, stamp]);
  const action = ticketActionOf(t);
  const merge = merges?.filter(m => m.ticketId === t.id).at(-1);
  const qa = detail?.qaRuns?.at(-1);
  const item = t.item;
  return (
    <div className="ticket-pane">
      <section className="tp-head" aria-label="Where it is">
        <div className="tp-row">
          <PhasePipeline words steps={pipelineOf(t.state.phase)} labels={PIPELINE_STEPS} />
          <span className={`tk-phase ph-${t.state.phase}`}>{PHASE_LABEL[t.state.phase]}{t.state.paused ? ` · ${PAUSE_LABEL[t.state.paused.reason]}` : ''}</span>
        </div>
        <div className="tp-row hint">
          <span className="num">attempt {Math.max(1, t.state.attempt)}/{MAX_ATTEMPTS} · output {Math.max(1, t.state.output)}/{MAX_OUTPUTS}</span>
          <Badges badges={ticketBadges(t).filter(b => b.tone !== 'plain')} />
        </div>
        {item && (
          <div className="tp-row tp-links">
            <LinkButton size="sm" onClick={() => { openStage('plan'); selectRoadmapItem(item.id); }}>Roadmap › {item.title}</LinkButton>
            <Tag tip="The roadmap item's stage">{STAGE_LABEL[item.stage] ?? item.stage}</Tag>
            {item.specLink && <LinkButton size="sm" onClick={() => void openSpecLink(item.specLink!.ref, item.specLink!.section ?? undefined)}>
              Spec{item.specLink.section ? ` § ${item.specLink.section}` : ''}{item.specLink.version ? ` v${item.specLink.version}` : ''}</LinkButton>}
            {item.designLink && <LinkButton size="sm" onClick={() => void openSpecLink(item.designLink!.ref, item.designLink!.section ?? undefined)}>
              Design{item.designLink.version ? ` v${item.designLink.version}` : ''}</LinkButton>}
          </div>
        )}
        {(action || t.waitingQuestion || (t.mergeReasons?.length ?? 0) > 0) && (
          <div className={cx('tp-callout', action && 'is-attention')}>
            {t.waitingQuestion && <p className="tp-question"><StateGlyph state="waiting_input" /> {t.waitingQuestion.text}</p>}
            {action?.kind === 'merge' && (t.mergeReasons?.length ?? 0) > 0 && (
              <ul className="tp-reasons">{t.mergeReasons!.map((r, i) => <li key={i}>{r}</li>)}</ul>
            )}
            <div className="row">
              {action?.kind === 'merge' && <Button size="sm" variant="primary" onClick={() => onMerge(t.id)}>Review merge</Button>}
              {action?.kind === 'answer' && <Button size="sm" variant="primary" onClick={onAnswer}>Answer the CTO</Button>}
              {action?.kind === 'reply' && t.waitingQuestion?.nodeId && <Button size="sm" variant="primary" onClick={() => selectWorkNode(t.waitingQuestion!.nodeId)}>Reply to the worker</Button>}
              {action?.kind === 'escalated' && <span className="hint">Escalated to you: answer in the CTO's questions.</span>}
            </div>
          </div>
        )}
      </section>

      {item && item.acceptance.length > 0 && <Acceptance criteria={item.acceptance} qa={qa} />}

      <section aria-label="Attempts and outputs">
        <SectionHeader title="Attempts" count={detail?.attempts.length ?? null} />
        {!detail ? <p className="hint">Loading…</p>
          : <Timeline attempts={detail.attempts} outputs={detail.outputs ?? []} current={t.state.attempt} />}
      </section>

      {merge && (
        <section aria-label="Merge">
          <SectionHeader title="Merge" />
          <MergeCardView m={merge} compact />
        </section>
      )}

      <section aria-label="More">
        <details className="tp-more">
          <summary>Instructions from the CTO</summary>
          {t.instructions ? <Markdown text={t.instructions} /> : <p className="hint">None.</p>}
        </details>
        {detail?.attempts.some(a => a.branch) && (
          <details className="tp-more">
            <summary>Branches</summary>
            <ul className="tp-branches">{detail.attempts.filter(a => a.branch).map(a => <li key={a.id}>attempt {a.number}: <code>{a.branch}</code>{a.baseSha ? <span className="hint"> from {a.baseSha.slice(0, 8)}</span> : null}</li>)}</ul>
          </details>
        )}
      </section>
    </div>
  );
}

/** Each acceptance criterion with the QA tests that check it (the QA report's explicit 1-based criterion numbers). */
function Acceptance({ criteria, qa }: { criteria: string[]; qa: QaRunView | undefined }) {
  const tests = (i: number) => qa?.report?.tests.filter(x => x.criterion === i + 1) ?? [];
  const not = (i: number) => qa?.report?.notCovered.find(x => x.index === i + 1);
  const already = (i: number) => qa?.report?.alreadySatisfied?.find(x => x.index === i + 1);
  const covered = qa?.report ? criteria.filter((_, i) => tests(i).length).length : null;
  return (
    <section aria-label="Acceptance criteria">
      <SectionHeader title="Acceptance" meta={covered != null ? `${covered}/${criteria.length} covered by QA tests` : qa ? `QA ${qa.status}` : 'no QA run'} />
      <ol className="tp-criteria">
        {criteria.map((c, i) => {
          const ts = tests(i); const n = not(i); const a = already(i);
          return (
            <li key={i} className="tp-criterion">
              <StateGlyph state={ts.length ? 'done' : n ? 'failed' : 'idle'} />
              <span>{c}</span>
              <span className="hint tp-criterion-tests">
                {ts.length ? ts.map(x => x.file).filter((f, k, all) => all.indexOf(f) === k).join(', ') : n ? `not covered: ${n.reason}` : a ? `already met: ${a.reason}` : ''}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Attempts › outputs, oldest first; failed attempts collapsed with their reason. */
function Timeline({ attempts, outputs, current }: { attempts: Attempt[]; outputs: OutputTimelineEntry[]; current: number }) {
  if (!attempts.length && !outputs.length) return <p className="hint">No attempt has started yet.</p>;
  const nums = [...new Set([...attempts.map(a => a.number), ...outputs.map(o => o.attempt)])].sort((a, b) => a - b);
  return (
    <ol className="tp-attempts">
      {nums.map(n => {
        const a = attempts.find(x => x.number === n);
        const outs = outputs.filter(o => o.attempt === n);
        const failed = a?.outcome === 'failed';
        const body = outs.length ? outs.map(o => <OutputEntry key={`${o.attempt}:${o.output}`} o={o} />) : <li className="hint">No output yet.</li>;
        return (
          <li key={n} className={cx('tp-attempt', failed && 'is-failed')}>
            {failed && n < current ? (
              <details>
                <summary><StateGlyph state="failed" /> Attempt {n} · failed{a?.failureReason ? `: ${a.failureReason}` : ''}</summary>
                <ol className="tp-outputs">{body}</ol>
              </details>
            ) : (
              <>
                <p className="tp-attempt-head"><StateGlyph state={failed ? 'failed' : a?.outcome === 'approved' ? 'done' : 'running'} /> Attempt {n}{a?.createdAt ? <> <MetaLine tone="meta"><span>{timeLabel(a.createdAt)}</span></MetaLine></> : null}</p>
                <ol className="tp-outputs">{body}</ol>
              </>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function OutputEntry({ o }: { o: OutputTimelineEntry }) {
  return (
    <li>
      <p className="tp-output-head">
        Output {o.output}{(o.commit || o.diffStat || o.filesChanged != null) && <> <MetaLine tone="meta">
          <CommitHash sha={o.commit} />
          {o.diffStat ? <span className="num">{o.diffStat}</span> : o.filesChanged != null ? <span>{o.filesChanged} files</span> : null}
        </MetaLine></>}
        {o.workerNodeId && <> · <LinkButton size="sm" onClick={() => selectWorkNode(o.workerNodeId)}>worker transcript</LinkButton></>}
      </p>
      {o.checks && (
        <div className="tp-check">
          <StateGlyph state={o.checks.status === 'passed' ? 'done' : o.checks.status === 'failed' ? 'failed' : o.checks.status === 'running' ? 'running' : 'idle'} />
          <span>checks {CHECK_WORD[o.checks.status] ?? o.checks.status}</span>
          {o.checks.commands.length > 0 && <span className="hint"> · {o.checks.commands.map(c => `${c.command}${c.exitCode != null ? ` (exit ${c.exitCode})` : ''}`).join(', ')}</span>}
          {o.checks.tail && <details><summary>output</summary><pre className="tr-json">{o.checks.tail}</pre></details>}
        </div>
      )}
      {o.reviews.map(r => (
        <div key={r.id} className="tp-review">
          <StateGlyph state={r.verdict === 'approve' ? 'done' : r.verdict === 'request_changes' || r.verdict === 'failed' ? 'failed' : 'running'} />
          <span className="tp-review-who">{reviewerTitle(r.role)}</span>
          <span className="hint"> {r.model}</span>
          <span> · {VERDICT_WORD[r.verdict ?? 'pending']}</span>
          {r.flaggedForOwner && <span className="badge tone-flag" data-tip={r.flagReason ?? undefined}> ⚑ flagged for you</span>}
          {r.nodeId && <> · <LinkButton size="sm" onClick={() => selectWorkNode(r.nodeId)}>transcript</LinkButton></>}
          {r.error && <p className="is-error">{r.error}</p>}
          {r.findings.length > 0 && (
            <ul className="tp-findings">
              {r.findings.map((f, i) => (
                <li key={i}>
                  <Tag tone={['blocker', 'critical', 'high'].includes(f.severity) ? 'warn' : undefined}>{f.severity}</Tag>
                  {(f.area || f.category) && <Tag>{f.area ?? f.category}</Tag>}
                  {' '}<code>{f.file}{f.line ? `:${f.line}` : ''}</code> {f.summary}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {o.report?.summary && <p className="hint tp-report">Worker's report: {o.report.summary}</p>}
    </li>
  );
}

