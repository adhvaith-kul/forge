// Merging (docs/ORCHESTRATOR.md §8 O4): the owner's merge card (Review inbox, Work "Needs you", ticket details),
// the project's merge feed with revert, and the settings for reviews and merging. Every value is a server field.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadReview, refreshTickets, toast, useStore } from '../store.ts';
import { REVIEW_ROLE_LABEL, type MergeBase, type MergeCard, type MergeStatus, type ModelInfo, type OrchSettings, type ReviewerKind } from '../types.ts';
import { EFFORT_LABEL, timeLabel } from '../lib.ts';
import { Banner, Button, Checkbox, IconButton, MetaLine, RadioGroup, Select, Status, Stepper, confirmAction, cx, type StatusKind, SectionHeader, Tag, Card } from '../ui/index.ts';
import { CommitHash, SHORT_SHA } from './CommitHash.tsx';

export const MERGE_STATUS: Record<MergeStatus, { label: string; kind: StatusKind }> = {
  awaiting_owner: { label: 'Waits for you', kind: 'review' },
  ready_to_merge: { label: 'Ready · the CTO may merge it', kind: 'approved' },
  merging: { label: 'Merging', kind: 'progress' },
  merged: { label: 'Merged', kind: 'approved' },
  refused: { label: 'Not merged · sent back', kind: 'error' },
  rejected: { label: 'Rejected by you', kind: 'neutral' },
  superseded: { label: 'Replaced by a newer output', kind: 'neutral' },
  reverted: { label: 'Reverted', kind: 'neutral' },
};
const REVIEWER_LABEL: Record<ReviewerKind, string> = { gpt: 'GPT', claude: 'Claude', openrouter: 'OpenRouter', gemini: 'Gemini' };
const REVIEW_STATUS: Record<string, string> = { approved: 'approved', changes: 'requested changes', failed: 'failed', running: 'reviewing', skipped: 'skipped' };
const CHECKS_LABEL: Record<string, string> = {
  passed: 'passed', failed: 'failed', not_configured: 'no check commands configured', running: 'running', cancelled: 'not run', same_tree: 'same tree as the reviewed output (already passed)',
};
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, SHORT_SHA) : '');
const PENDING: MergeStatus[] = ['awaiting_owner', 'ready_to_merge'];

/** One merge candidate: what the owner decides on. `compact` drops the header (inside ticket details). */
export function MergeCardView({ m, compact }: { m: MergeCard; compact?: boolean }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const base = useStore(s => s.work?.merges?.base ?? null);
  const pending = PENDING.includes(m.status);
  const st = MERGE_STATUS[m.status];
  const decide = async (decision: 'approve' | 'reject') => {
    const reasons = m.reasons;
    const ok = await confirmAction(decision === 'approve' ? {
      title: `Merge “${m.ticketTitle}”?`, confirmLabel: 'Approve and merge',
      body: <>
        <p>Commit <code>{short(m.commitSha)}</code> is merged into <code>{base?.branch ?? 'the base branch'}</code> in Assembly Line's copy of the repository (not pushed).
          The app re-checks it first; anything new sends it back to you.</p>
        {reasons.length > 0 && <><p>Your approval covers:</p><ul>{reasons.map(r => <li key={r}>{r}</li>)}</ul></>}
      </>,
    } : {
      title: `Reject “${m.ticketTitle}”?`, confirmLabel: 'Reject', danger: true,
      body: note.trim() ? <p>Your note goes to the worker as findings for its next output.</p>
        : <p>Without a note the worker only learns that you rejected it. It counts as an output in the attempt.</p>,
    });
    if (!ok) return;
    setBusy(true);
    const r = await attempt(() => api.decideMerge(m.ticketId, { decision, commitSha: m.commitSha, note: note.trim() || undefined }));
    setBusy(false);
    if (r) {
      toast(decision === 'approve' ? 'Approved · merging' : 'Rejected · sent to the worker', 'info');
      setNote('');
      void refreshTickets().catch(() => {}); void loadReview().catch(() => {});
    }
  };
  return (
    <article className={cx('kb-item merge-card', `is-${m.status}`, compact && 'is-compact')} data-merge={m.id}>
      {!compact && (
        <header>
          <Tag>merge</Tag>
          <span className="merge-title">{m.ticketTitle}</span>
          <Status kind={st.kind} dot>{st.label}</Status>
        </header>
      )}
      <MetaLine as="p" tone="meta">
        {compact && <Status kind={st.kind} dot>{st.label}</Status>}
        <span>attempt {m.attempt} · output {m.output}</span>
        <CommitHash sha={m.commitSha} />
        {m.diffStat && <span className="num">{m.diffStat}</span>}
        <span>{timeLabel(m.createdAt)}</span>
      </MetaLine>
      {m.outcome && !pending && <p className={cx('merge-outcome', m.status === 'refused' && 'is-error')}>{m.outcome}</p>}
      {pending && m.reasons.length > 0 && (
        <div className="merge-reasons">
          <span className="subhead">Why it needs you</span>
          <ul>{m.reasons.map(r => <li key={r}>{r}</li>)}</ul>
        </div>
      )}
      {m.status === 'merged' && m.mergeCommit && (
        <p className="merge-done">Merged by {m.mergedBy === 'cto' ? 'the CTO' : 'you'} as <code data-tip={m.mergeCommit}>{short(m.mergeCommit)}</code>
          {m.mergedAt && <span className="hint"> · {timeLabel(m.mergedAt)}</span>}
          {m.mergeChecks && <span className="hint"> · checks on the merge result: {CHECKS_LABEL[m.mergeChecks.status]}</span>}</p>
      )}
      {m.status === 'reverted' && <p className="merge-done">Reverted by you as <code>{short(m.revertCommit)}</code>{m.revertedAt && <span className="hint"> · {timeLabel(m.revertedAt)}</span>}</p>}
      <div className="merge-grid">
        <section aria-label="Reviews">
          <span className="subhead">Reviews</span>
          {m.reviews.length === 0 ? <p className="hint">None recorded.</p> : (
            <ul className="merge-reviews">
              {m.reviews.map((r, i) => (
                <li key={i}>
                  <span className={cx('merge-verdict', `is-${r.status}`)}>{r.status === 'approved' ? '✓' : r.status === 'changes' ? '✗' : '·'}</span>{' '}
                  <strong>{r.role ? REVIEW_ROLE_LABEL[r.role] : 'Reviewer'}</strong> <span className="hint">{r.model}</span> {REVIEW_STATUS[r.status] ?? r.status}
                  {r.flagForOwner && <span className="merge-flag" data-tip={r.flagReason ?? undefined}> · flagged for you{r.flagReason ? `: ${r.flagReason}` : ''}</span>}
                  {r.findings.length > 0 && (
                    <ul className="tk-findings">{r.findings.map((f, j) => (
                      <li key={j}><span className="merge-sev">[{f.severity}{f.area ? ` · ${f.area}` : ''}]</span> <code>{f.file}{f.line ? `:${f.line}` : ''}</code> — {f.summary}</li>
                    ))}</ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section aria-label="Checks">
          <span className="subhead">Checks</span>
          {!m.checks ? <p className="hint">Not run.</p> : (
            <>
              <p className={cx('merge-checks', `is-${m.checks.status}`)}>{CHECKS_LABEL[m.checks.status] ?? m.checks.status}</p>
              {m.checks.results.map((r, i) => (
                <details key={i} className="merge-check">
                  <summary><code>{r.command}</code> {r.timedOut ? 'timed out' : `exit ${r.exitCode}`}</summary>
                  {r.tail ? <pre className="merge-tail">{r.tail}</pre> : <p className="hint">No output.</p>}
                </details>
              ))}
            </>
          )}
        </section>
      </div>
      <section aria-label="Changed files">
        <span className="subhead">Changed files <span className="hint num">{m.files.length}</span></span>
        <ul className="merge-files">
          {m.files.map(f => <li key={f.path} className={cx(f.protected && 'is-protected')}><code>{f.path}</code>{f.protected && <> <Tag tone="warn">protected</Tag></>}</li>)}
        </ul>
      </section>
      {pending && (
        <div className="merge-actions">
          <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)} aria-label="Note"
            placeholder="Note (optional; on reject it goes to the worker)" maxLength={4000} />
          <div className="row">
            {m.status === 'ready_to_merge' && <span className="hint">Eligible: the CTO may merge it under your policy. You can decide now.</span>}
            <span className="spacer" />
            <Button size="sm" disabled={busy} onClick={() => void decide('reject')}>Reject</Button>
            <Button size="sm" variant="primary" loading={busy} onClick={() => void decide('approve')}>Approve merge</Button>
          </div>
        </div>
      )}
      {m.status === 'merging' && <p className="hint"><span className="spinner" aria-hidden="true" /> Re-checking and merging…</p>}
    </article>
  );
}

/** Where merged work lives, and the command that brings it into the owner's checkout. */
export function MergeBaseLine({ base }: { base: MergeBase }) {
  const copy = () => void navigator.clipboard?.writeText(base.pullCommand).then(() => toast('Copied', 'info'), () => toast('Could not copy', 'error'));
  return (
    <div className="merge-base">
      <p className="hint">
        Merges land on <code>{base.branch}</code> in Assembly Line's copy of the repository; nothing is pushed.{' '}
        {base.aheadOfSynced > 0
          ? <>{base.aheadOfSynced} commit{base.aheadOfSynced === 1 ? ' is' : 's are'} not in your repository yet. To bring {base.aheadOfSynced === 1 ? 'it' : 'them'} into your checkout:</>
          : <>It matches your repository.</>}
      </p>
      {base.aheadOfSynced > 0 && (
        <div className="merge-cmd"><code>{base.pullCommand}</code><IconButton label="Copy command" icon="copy" size="sm" onClick={copy} /></div>
      )}
    </div>
  );
}

/** The project's merges, newest first: merged (by the CTO or you) with revert, and everything that did not merge. */
export function MergeFeed() {
  const merges = useStore(s => s.work?.merges ?? null);
  const [all, setAll] = useState(false);
  if (!merges) return null;
  const done = merges.merges.filter(m => m.status === 'merged' || m.status === 'reverted');
  const other = merges.merges.filter(m => !['merged', 'reverted', ...PENDING, 'merging'].includes(m.status));
  const revert = async (m: MergeCard) => {
    if (!(await confirmAction({ title: `Revert “${m.ticketTitle}”?`, confirmLabel: 'Revert merge', danger: true,
      body: <p>A revert commit undoes <code>{short(m.mergeCommit)}</code> on <code>{merges.base?.branch ?? 'the base branch'}</code>. The roadmap item goes back to Ready.</p> }))) return;
    const r = await attempt(() => api.revertMerge(m.ticketId));
    if (r) { toast('Reverted', 'info'); void refreshTickets().catch(() => {}); }
  };
  return (
    <Card label="Merges" title="Merges" meta={`${done.filter(m => m.status === 'merged').length} merged · ${done.filter(m => m.mergedBy === 'cto').length} by the CTO`}>
      {merges.base && <MergeBaseLine base={merges.base} />}
      {done.length === 0 ? <p className="hint">Nothing merged yet.</p> : (
        <ul className="merge-feed">
          {done.map(m => (
            <li key={m.id} className={cx(m.status === 'reverted' && 'is-reverted')}>
              <span className={cx('merge-by', m.mergedBy === 'cto' && 'is-cto')}>{m.mergedBy === 'cto' ? 'CTO' : 'You'}</span>
              <span className="merge-feed-title">{m.ticketTitle}</span>
              <MetaLine tone="meta"><CommitHash sha={m.mergeCommit} />{m.mergedAt && <span>{timeLabel(m.mergedAt)}</span>}</MetaLine>
              {m.status === 'reverted'
                ? <span className="hint">reverted</span>
                : <Button variant="danger" size="sm" onClick={() => void revert(m)}>Revert</Button>}
            </li>
          ))}
        </ul>
      )}
      {other.length > 0 && (
        <details className="cto-older" open={all} onToggle={e => setAll((e.target as HTMLDetailsElement).open)}>
          <summary>Not merged ({other.length})</summary>
          {all && other.map(m => <MergeCardView key={m.id} m={m} />)}
        </details>
      )}
    </Card>
  );
}

// ------------------------------------------------------------------ settings: reviews and merging

const KINDS: ReviewerKind[] = ['gpt', 'claude', 'openrouter', 'gemini'];
const KIND_HINT: Record<ReviewerKind, string> = {
  gpt: 'Codex on your ChatGPT plan', claude: 'Claude Code on your Claude plan', openrouter: 'Your OpenRouter key and credits', gemini: 'Your Google Gemini API key',
};
const REVIEW_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const lines = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean);

/** The editable form of the orchestrator settings (shared by the project's dialog and Settings → Defaults). */
export interface OrchForm {
  on: Record<ReviewerKind, boolean>; model: Record<ReviewerKind, string>; effort: Record<ReviewerKind, string>;
  policy: OrchSettings['mergePolicy']; globs: string; checks: string; domains: string; readable: string; turnsOn: boolean; turns: number;
  designerKind: ReviewerKind; designerModel: string; designerEffort: string;
  qaOn: boolean; qaKind: 'claude' | 'gpt'; qaModel: string; qaEffort: string; testGlobs: string;
  secOn: boolean; secKind: '' | 'gpt' | 'claude'; secModel: string; securityGlobs: string;
  writerOn: boolean; writerKind: 'claude' | 'gpt'; writerModel: string; writerEffort: string; docsGlobs: string;
}
export function toOrchForm(x: Omit<OrchSettings, 'notes'>): OrchForm {
  const on = { gpt: false, claude: false, openrouter: false, gemini: false }, model = { gpt: '', claude: '', openrouter: '', gemini: '' }, effort = { gpt: '', claude: '', openrouter: '', gemini: '' };
  for (const r of x.reviewers) { on[r.kind] = true; model[r.kind] = r.model; effort[r.kind] = r.effort ?? ''; }
  return { on, model, effort, policy: x.mergePolicy, globs: x.protectedGlobs.join('\n'), checks: x.checkCommands.join('\n'),
    domains: x.allowedDomains.join('\n'), readable: (x.readablePaths ?? []).join('\n'), turnsOn: x.workerMaxTurns !== null, turns: x.workerMaxTurns ?? 40,
    designerKind: x.designer?.kind ?? 'claude', designerModel: x.designer?.model ?? 'claude-opus-5-5', designerEffort: x.designer?.effort ?? '',
    ...specialistsForm(x.specialists) };
}
const SPECIALIST_DEFAULTS: OrchSettings['specialists'] = {
  qa: { enabled: true, model: 'claude-sonnet-5-5', effort: 'medium', testGlobs: ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*'] },
  security: { enabled: true, reviewer: null, securityGlobs: [] },
  writer: { enabled: false, model: 'claude-sonnet-5-5', effort: 'low', docsGlobs: ['README.md', 'docs/**', 'CHANGELOG.md'] },
};
function specialistsForm(sp: OrchSettings['specialists'] | undefined) {
  const s = sp ?? SPECIALIST_DEFAULTS;
  const rk = s.security.reviewer?.kind;
  return {
    qaOn: s.qa.enabled, qaKind: s.qa.kind ?? 'claude', qaModel: s.qa.model, qaEffort: s.qa.effort ?? '', testGlobs: s.qa.testGlobs.join('\n'),
    secOn: s.security.enabled, secKind: (rk === 'gpt' || rk === 'claude' ? rk : '') as OrchForm['secKind'], secModel: s.security.reviewer?.model ?? '',
    securityGlobs: s.security.securityGlobs.join('\n'),
    writerOn: s.writer.enabled, writerKind: s.writer.kind ?? 'claude', writerModel: s.writer.model, writerEffort: s.writer.effort ?? '', docsGlobs: s.writer.docsGlobs.join('\n'),
  };
}
export function fromOrchForm(f: OrchForm): Omit<OrchSettings, 'notes'> {
  const reviewers = KINDS.filter(k => f.on[k]).map(k => ({ kind: k, model: f.model[k].trim(), ...(k !== 'openrouter' && f.effort[k] ? { effort: f.effort[k] } : {}) }));
  return { reviewers, mergePolicy: f.policy, protectedGlobs: lines(f.globs), checkCommands: lines(f.checks), allowedDomains: lines(f.domains),
    readablePaths: lines(f.readable), workerMaxTurns: f.turnsOn ? f.turns : null,
    designer: { ...(f.designerKind !== 'claude' ? { kind: f.designerKind } : {}), model: f.designerModel.trim(), effort: f.designerKind === 'openrouter' ? null : (f.designerEffort || null) },
    specialists: {
      qa: { enabled: f.qaOn, ...(f.qaKind !== 'claude' ? { kind: f.qaKind } : {}), model: f.qaModel.trim(), effort: f.qaEffort || null, testGlobs: lines(f.testGlobs) },
      security: { enabled: f.secOn, reviewer: f.secKind && f.secModel.trim() ? { kind: f.secKind, model: f.secModel.trim() } : null, securityGlobs: lines(f.securityGlobs) },
      writer: { enabled: f.writerOn, ...(f.writerKind !== 'claude' ? { kind: f.writerKind } : {}), model: f.writerModel.trim(), effort: f.writerEffort || null, docsGlobs: lines(f.docsGlobs) },
    } };
}

/** Model lists for the reviewer pickers (the providers' own catalogs). */
function useReviewerModels() {
  const [models, setModels] = useState<Record<'gpt' | 'claude' | 'gemini', ModelInfo[]>>({ gpt: [], claude: [], gemini: [] });
  useEffect(() => {
    void api.models('chatgpt').then(c => setModels(m => ({ ...m, gpt: c.models }))).catch(() => {});
    void api.models('claude-cli').then(c => setModels(m => ({ ...m, claude: c.models }))).catch(() => {});
    void api.models('gemini').then(c => setModels(m => ({ ...m, gemini: c.models }))).catch(() => {});
  }, []);
  return models;
}

/** Reviewers, merge policy, protected paths, check commands, network and the worker turn limit. */
export function OrchSettingsFields({ form, onChange }: { form: OrchForm; onChange: (f: OrchForm) => void }) {
  const models = useReviewerModels();
  const set = (p: Partial<OrchForm>) => onChange({ ...form, ...p });
  const { on, model, effort } = form;
  // Effort options for a model, from its harness's own report: GPT reviewers run in Codex (`model/list` reports the
  // default and supported values); Claude Code reports supported values but no default. Nothing is assumed.
  const effortOptions = (k: 'gpt' | 'claude' | 'gemini', modelId: string) => {
    const info = models[k].find(m => m.id === modelId);
    const def = k === 'gpt' ? info?.codexDefaultEffort ?? null : info?.defaultEffort ?? null;
    const reported = k === 'gpt' ? info?.codexEfforts : info?.efforts;
    const values = reported?.length ? reported : REVIEW_EFFORTS;
    return [
      { value: '', label: def ? `Default (${(EFFORT_LABEL[def] ?? def).toLowerCase()})` : 'Default (not reported)' },
      ...values.map(x => ({ value: x, label: EFFORT_LABEL[x] ?? x })),
    ];
  };
  const modelOptions = (k: 'gpt' | 'claude' | 'gemini', current = model[k]) => [
    { value: '', label: 'Choose a model' },
    ...models[k].map(m => ({ value: m.id, label: m.displayName, secondary: m.id })),
    ...(current && !models[k].some(m => m.id === current) ? [{ value: current, label: current, secondary: 'current' }] : []),
  ];
  return (
    <>
      <fieldset className="orch-group">
        <legend className="field-label">Reviewers · every selected reviewer must approve each output</legend>
        {KINDS.map(k => (
          <div key={k} className="orch-reviewer">
            <Checkbox label={REVIEWER_LABEL[k]} description={KIND_HINT[k]} checked={on[k]} onChange={e => set({ on: { ...on, [k]: e.target.checked } })} />
            {on[k] && (
              <div className="row orch-reviewer-model">
                {k === 'openrouter'
                  ? <input className="control" value={model.openrouter} placeholder="provider/model" aria-label="OpenRouter model"
                      onChange={e => set({ model: { ...model, openrouter: e.target.value } })} />
                  : <Select label={`${REVIEWER_LABEL[k]} reviewer model`} value={model[k]} onChange={v => set({ model: { ...model, [k]: v } })} options={modelOptions(k)} showSecondary mono />}
                {k !== 'openrouter' && (
                  <Select label={`${REVIEWER_LABEL[k]} reviewer effort`} value={effort[k]} onChange={v => set({ effort: { ...effort, [k]: v } })}
                    options={effortOptions(k as 'gpt' | 'claude' | 'gemini', model[k])} />
                )}
              </div>
            )}
          </div>
        ))}
        <p className="field-hint">Any model may review, including the one a worker uses. A reviewer from another provider usually catches more.</p>
      </fieldset>
      <fieldset className="orch-group">
        <legend className="field-label">UI/UX designer · {REVIEWER_LABEL[form.designerKind]}</legend>
        <p className="field-hint">Leads design discussions in the Design stage, and reviews every output of a ticket whose roadmap item has a user interface (in addition to the reviewers above).</p>
        <div className="row orch-reviewer-model">
          <Select label="Designer provider" value={form.designerKind}
            onChange={v => {
              const nextKind = v as ReviewerKind;
              const nextModel = nextKind === 'openrouter' ? '' : (models[nextKind as 'gpt' | 'claude' | 'gemini'][0]?.id ?? '');
              set({ designerKind: nextKind, designerModel: nextModel, designerEffort: '' });
            }}
            options={KINDS.map(k => ({ value: k, label: REVIEWER_LABEL[k] }))} />
          {form.designerKind === 'openrouter'
            ? <input className="control" value={form.designerModel} placeholder="provider/model" aria-label="Designer OpenRouter model"
                onChange={e => set({ designerModel: e.target.value })} />
            : <Select label="Designer model" value={form.designerModel} onChange={v => set({ designerModel: v })}
                options={modelOptions(form.designerKind as 'gpt' | 'claude' | 'gemini', form.designerModel)} showSecondary mono />}
          {form.designerKind !== 'openrouter' && (
            <Select label="Designer effort" value={form.designerEffort} onChange={v => set({ designerEffort: v })}
              options={effortOptions(form.designerKind as 'gpt' | 'claude' | 'gemini', form.designerModel)} />
          )}
        </div>
      </fieldset>
      <fieldset className="orch-group">
        <legend className="field-label">Specialists · each is held to its job by the app, not just its instructions</legend>
        <div className="orch-reviewer">
          <Checkbox label="QA / test engineer" checked={form.qaOn} onChange={e => set({ qaOn: e.target.checked })}
            description="Before a ticket's worker starts, writes its acceptance tests. It can change only test files, and its tests must fail on the current code. Workers may not change them without the CTO's recorded approval." />
          {form.qaOn && (
            <>
              <div className="row orch-reviewer-model">
                <Select label="QA provider" value={form.qaKind}
                  onChange={v => {
                    const nextKind = v as 'claude' | 'gpt';
                    const nextModel = models[nextKind][0]?.id ?? '';
                    set({ qaKind: nextKind, qaModel: nextModel, qaEffort: '' });
                  }}
                  options={[{ value: 'claude', label: 'Claude' }, { value: 'gpt', label: 'GPT' }]} />
                <Select label="QA model" value={form.qaModel} onChange={v => set({ qaModel: v })} options={modelOptions(form.qaKind, form.qaModel)} showSecondary mono />
                <Select label="QA effort" value={form.qaEffort} onChange={v => set({ qaEffort: v })}
                  options={effortOptions(form.qaKind, form.qaModel)} />
              </div>
              <label className="field">
                <span className="field-label">Test paths · one per line; the only files QA may write</span>
                <textarea className="control" rows={3} value={form.testGlobs} onChange={e => set({ testGlobs: e.target.value })} />
              </label>
            </>
          )}
        </div>
        <div className="orch-reviewer">
          <Checkbox label="Security reviewer" checked={form.secOn} onChange={e => set({ secOn: e.target.checked })}
            description="Read-only. Required on any output that changes a security path below (or when the CTO asks). Every finding names its category and severity; high or critical always comes to you." />
          {form.secOn && (
            <>
              <div className="row orch-reviewer-model">
                <Select label="Security reviewer" value={form.secKind} onChange={v => set({ secKind: v as OrchForm['secKind'], secModel: '' })}
                  options={[{ value: '', label: 'Default: the GPT reviewer, else Claude' }, { value: 'gpt', label: 'GPT' }, { value: 'claude', label: 'Claude' }]} />
                {form.secKind && <Select label="Security reviewer model" value={form.secModel} onChange={v => set({ secModel: v })} options={modelOptions(form.secKind, form.secModel)} showSecondary mono />}
              </div>
              <label className="field">
                <span className="field-label">Security paths · one per line; a change touching one gets the security reviewer</span>
                <textarea className="control" rows={4} value={form.securityGlobs} onChange={e => set({ securityGlobs: e.target.value })} />
              </label>
            </>
          )}
        </div>
        <div className="orch-reviewer">
          <Checkbox label="Technical writer" checked={form.writerOn} onChange={e => set({ writerOn: e.target.checked })}
            description="After merges, updates the documentation. It can change only the docs paths below and run no commands; its report must cite the merges, and its change is checked, reviewed and merged like any other." />
          {form.writerOn && (
            <>
              <div className="row orch-reviewer-model">
                <Select label="Writer provider" value={form.writerKind}
                  onChange={v => {
                    const nextKind = v as 'claude' | 'gpt';
                    const nextModel = models[nextKind][0]?.id ?? '';
                    set({ writerKind: nextKind, writerModel: nextModel, writerEffort: '' });
                  }}
                  options={[{ value: 'claude', label: 'Claude' }, { value: 'gpt', label: 'GPT' }]} />
                <Select label="Writer model" value={form.writerModel} onChange={v => set({ writerModel: v })} options={modelOptions(form.writerKind, form.writerModel)} showSecondary mono />
                <Select label="Writer effort" value={form.writerEffort} onChange={v => set({ writerEffort: v })}
                  options={effortOptions(form.writerKind, form.writerModel)} />
              </div>
              <label className="field">
                <span className="field-label">Documentation paths · one per line; the only files the writer may change</span>
                <textarea className="control" rows={3} value={form.docsGlobs} onChange={e => set({ docsGlobs: e.target.value })} />
              </label>
            </>
          )}
        </div>
      </fieldset>
      <RadioGroup label="Merging" value={form.policy} onChange={policy => set({ policy })} options={[
        { value: 'owner_approves_all', label: 'I approve every merge', description: 'Approved changes wait for you in the Review inbox.' },
        { value: 'cto_merges_eligible', label: 'The CTO merges eligible changes',
          description: 'Every reviewer approved, checks passed, it applies cleanly, no protected path, nothing flagged for you. Everything else waits for you.' },
      ]} />
      <label className="field">
        <span className="field-label">Protected paths · one per line; a change touching one always waits for you</span>
        <textarea className="control" rows={5} value={form.globs} onChange={e => set({ globs: e.target.value })} />
      </label>
      <label className="field">
        <span className="field-label">Check commands · one per line, run in the OS sandbox before each review and on the merge result</span>
        <textarea className="control" rows={2} value={form.checks} onChange={e => set({ checks: e.target.value })} placeholder="npm test" />
        <span className="field-hint">Without one, nothing is eligible for the CTO to merge.</span>
      </label>
      <label className="field">
        <span className="field-label">Network for Claude workers · domains, one per line (check commands never get network)</span>
        <textarea className="control" rows={2} value={form.domains} onChange={e => set({ domains: e.target.value })} placeholder="registry.npmjs.org" />
      </label>
      <label className="field">
        <span className="field-label">Readable paths in your home folder · one per line; nothing else in home is readable by workers' commands and checks</span>
        <textarea className="control" rows={4} value={form.readable} onChange={e => set({ readable: e.target.value })} placeholder="~/.npm" />
        <span className="field-hint">For toolchains and caches. Credential folders and Assembly Line's data are never readable.</span>
      </label>
      <div className="field">
        <span className="field-label">Worker turn limit</span>
        <div className="row">
          <Checkbox label="Limit each worker turn" checked={form.turnsOn} onChange={e => set({ turnsOn: e.target.checked })} />
          {form.turnsOn && <Stepper label="Turns" value={form.turns} min={1} max={1000} onChange={turns => set({ turns })} />}
        </div>
      </div>
    </>
  );
}

/** The project's orchestrator settings (server/orchestrator/settings.ts), validated by the server. */
/** Reviews and merging for the open project (a section of Build's settings dialog). */
export function OrchSettingsPanel() {
  const pid = useStore(s => s.activeProjectId)!;
  const [s, setS] = useState<OrchSettings | null>(null);
  const [form, setForm] = useState<OrchForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fill = (x: OrchSettings) => { setS(x); setForm(toOrchForm(x)); };
  useEffect(() => { void attempt(async () => fill(await api.orchSettings(pid))); }, [pid]);
  const save = async () => {
    if (!form) return;
    setBusy(true); setError(null);
    try {
      fill(await api.updateOrchSettings(pid, fromOrchForm(form)));
      toast('Settings saved', 'info');
      void refreshTickets().catch(() => {});
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  if (!s || !form) return <p className="hint">Loading…</p>;
  return (
    <div className="orch-settings">
      {error && <Banner tone="danger">{error}</Banner>}
      {(s.notes ?? []).map(n => <Banner key={n} tone="info">{n}</Banner>)}
      <p className="hint">Copied from Settings → Defaults when this project was created; changes here apply to this project only.</p>
      <OrchSettingsFields form={form} onChange={setForm} />
      <div className="row"><span className="spacer" /><Button variant="primary" loading={busy} onClick={() => void save()}>Save settings</Button></div>
    </div>
  );
}
