// Build's settings (⋯ in the stage header): one dialog with three sections — Reviews and merging (per project), Budget (the
// project's Work limits, components/Budgets.tsx) and the CTO (model, effort, fresh sessions, the repository it reads, its
// opening brief, and Reset).
import { useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { attempt, refreshCto, toast, useStore, type BuildSettingsSection } from '../../store.ts';
import { ProjectBudgetPanel } from '../Budgets.tsx';
import type { CtoView, ModelInfo, Repo } from '../../types.ts';
import { EFFORT_LABEL } from '../../lib.ts';
import { OrchSettingsPanel } from '../Merge.tsx';
import { Button, Dialog, Segmented, Select, Stepper, Tabs, confirmAction, type ListOption } from '../../ui/index.ts';
import { CTO_EFFORTS } from './shared.tsx';

type Section = BuildSettingsSection;

export function BuildSettingsDialog({ onClose, initial = 'reviews' }: { onClose: () => void; initial?: Section }) {
  const [section, setSection] = useState<Section>(initial);
  const cto = useStore(s => s.work?.cto ?? null);
  return (
    <Dialog title="Build settings" onClose={onClose} size="lg"
      footer={<><span className="spacer" /><Button onClick={onClose}>Close</Button></>}>
      <Tabs label="Build settings" value={section} onChange={setSection}
        items={[{ id: 'reviews', label: 'Reviews and merging' }, { id: 'budget', label: 'Budget' }, { id: 'cto', label: 'CTO' }]} />
      <div className="build-settings-body">
        {section === 'reviews' && <OrchSettingsPanel />}
        {section === 'budget' && <ProjectBudgetPanel />}
        {section === 'cto' && (cto ? <CtoSettingsForm cto={cto} /> : <p className="hint">Loading…</p>)}
      </div>
    </Dialog>
  );
}

export function CtoSettingsForm({ cto }: { cto: CtoView }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [model, setModel] = useState(cto.settings.model);
  const [effort, setEffort] = useState(cto.settings.effort);
  const [rotate, setRotate] = useState<'never' | 'after'>(cto.settings.maxCompactions ? 'after' : 'never');
  const [max, setMax] = useState(cto.settings.maxCompactions ?? 3);
  const [repoId, setRepoId] = useState(cto.settings.repoId ?? '');
  const [busy, setBusy] = useState(false);
  const [brief, setBrief] = useState<string | null>(null);
  useEffect(() => {
    void api.models('claude-cli').then(c => setModels(c.models)).catch(() => setModels([]));
    void api.repos(pid).then(r => setRepos(r.repos)).catch(() => setRepos([]));
  }, [pid]);
  const modelOptions: ListOption[] = [
    ...(models ?? []).map(m => ({ value: m.id, label: m.displayName, secondary: m.id })),
    ...(models?.some(m => m.id === model) ? [] : [{ value: model, label: model, secondary: 'current' }]),
  ];
  const info = models?.find(m => m.id === model);
  const efforts = CTO_EFFORTS.filter(e => !info?.efforts || info.efforts.includes(e as never));
  const dirty = model !== cto.settings.model || effort !== cto.settings.effort || (rotate === 'never' ? null : max) !== cto.settings.maxCompactions
    || (repoId || null) !== cto.settings.repoId;
  const save = async () => {
    setBusy(true);
    const r = await attempt(() => api.ctoSettings(pid, { model, effort, maxCompactions: rotate === 'never' ? null : max, repoId: repoId || null }));
    setBusy(false);
    if (r) { toast('CTO settings saved. They apply from its next reply.', 'info'); void refreshCto(); }
  };
  const reset = async () => {
    if (!(await confirmAction({ title: 'Reset the CTO?', confirmLabel: 'Reset CTO', danger: true,
      body: 'The CTO starts afresh on its next reply, with a new opening brief built from the roadmap, tickets, decisions and notes. Its decisions, notes and questions are kept.' }))) return;
    const r = await attempt(() => api.ctoReset(pid));
    if (r) { toast('The CTO starts afresh on its next reply', 'info'); void refreshCto(); }
  };
  return (
    <div className="cto-section cto-settings">
      <div className="grid-2">
        <div className="field"><span className="field-label">Model</span>
          <Select label="CTO model" value={model} onChange={setModel} options={modelOptions} showSecondary mono />
          <span className="field-hint">Runs on your Claude plan through Claude Code.</span></div>
        <div className="field"><span className="field-label">Reasoning effort</span>
          <Select label="CTO effort" value={effort} onChange={setEffort} options={efforts.map(e => ({ value: e, label: EFFORT_LABEL[e] ?? e }))} /></div>
      </div>
      <div className="field"><span className="field-label">Start afresh</span>
        <div className="row">
          <Segmented label="Start afresh" value={rotate} onChange={setRotate}
            options={[{ value: 'never', label: 'Only when I reset' }, { value: 'after', label: 'After its context is compacted' }]} />
          {rotate === 'after' && <Stepper label="Times compacted" value={max} min={1} max={50} onChange={setMax} />}
        </div>
        <span className="field-hint">The CTO also starts afresh when a roadmap phase is finished. Its context has been compacted {cto.session.compactions} time{cto.session.compactions === 1 ? '' : 's'} since it last started afresh.</span>
      </div>
      <div className="field"><span className="field-label">Repository it reads</span>
        <Select label="CTO repository" value={repoId} onChange={setRepoId}
          options={[{ value: '', label: 'None', secondary: 'an empty folder' }, ...repos.map(r => ({ value: r.id, label: r.name, secondary: r.shortSha ?? r.status }))]} showSecondary />
        <span className="field-hint">Read-only: the CTO can read files and git history but never change them.</span></div>
      <div className="row"><Button size="sm" onClick={() => void attempt(async () => setBrief((await api.ctoBrief(pid)).brief))}>View the opening brief</Button>
        <span className="spacer" /><Button variant="primary" size="sm" disabled={!dirty} loading={busy} onClick={() => void save()}>Save settings</Button></div>
      <div className="cto-danger">
        <div><span className="subhead">Reset the CTO</span><p className="hint">The CTO starts afresh on its next reply. Decisions, notes and questions are kept.</p></div>
        <Button variant="danger" size="sm" onClick={() => void reset()}>Reset CTO</Button>
      </div>
      {brief !== null && (
        <Dialog title="Opening brief" onClose={() => setBrief(null)} size="lg">
          <p className="hint">What the CTO receives first when it starts afresh. It is built from your project's records; no agent summarises it.</p>
          <pre className="cto-brief">{brief}</pre>
        </Dialog>
      )}
    </div>
  );
}
