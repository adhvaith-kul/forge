// "Approve design…": one sheet that says exactly what an approval covers before the owner clicks — the document version,
// every screen with its version change (and Compare), notes not sent yet, and the roadmap items this approval lets the
// owner mark Designed (an explicit checkbox per item, through the roadmap's own gate). The server refuses the approval if
// anything changed after the sheet loaded (server/core/mockups.ts approveDesign).
import { useEffect, useState } from 'react';
import { ApiError } from '../../api.ts';
import { closeDesignApproval, toast } from '../../store.ts';
import { Banner, Button, Checkbox, Dialog, LinkButton, Status } from '../../ui/index.ts';
import { approveLabel, type ApprovalPreview } from '../../designStage.ts';
import { designApi } from './designData.ts';

export function ApproveDesignSheet({ documentId, onCompare, onOpenDocument, onOpenNotes }: {
  documentId: string;
  onCompare: (screen: string) => void;
  onOpenDocument: () => void;
  onOpenNotes: () => void;
}) {
  const [p, setP] = useState<ApprovalPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mark, setMark] = useState<Set<string>>(new Set());
  const load = async () => {
    try {
      const next = await designApi.preview(documentId);
      setP(next);
      // Items with nothing else missing start ticked; the owner unticks any to leave them Specified.
      setMark(new Set(next.items.filter(i => !i.missing.length).map(i => i.id)));
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void load(); }, [documentId]);
  const close = closeDesignApproval;
  const go = (fn: () => void) => { close(); fn(); };

  const approve = async () => {
    if (!p?.head) return;
    setBusy(true);
    try {
      const r = await designApi.approve(documentId, { versionId: p.head.id, screens: p.screens.map(s => ({ screen: s.screen, version: s.version })), markDesigned: [...mark] });
      const parts = ['Design approved'];
      if (r.designed.length) parts.push(`${r.designed.length} item${r.designed.length === 1 ? '' : 's'} marked Designed`);
      toast(parts.join(' · '), 'info');
      if (r.refused.length) toast(`Not marked Designed: ${r.refused.map(x => `${x.title} (${x.reason})`).join('; ')}`);
      close();
    } catch (e) {
      // Something changed while the sheet was open: show the latest state and say so.
      if (e instanceof ApiError && e.status === 409) { setError(e.message); await load(); }
      else setError((e as Error).message);
    } finally { setBusy(false); }
  };

  const changed = p?.screens.filter(s => s.state !== 'approved') ?? [];
  const footer = (
    <>
      <Button onClick={close}>Cancel</Button>
      <Button variant="positive" loading={busy} disabled={!p || p.nothingNew || !p.head} onClick={() => void approve()}>
        {p && !p.nothingNew ? approveLabel(p) : 'Approve'}
      </Button>
    </>
  );
  return (
    <Dialog variant="sheet" size="md" title={p ? `Approve “${p.document.title}”` : 'Approve design'} label="Approve design" onClose={close} footer={footer}>
      {error && <Banner tone="warn">{error}</Banner>}
      {!p ? <p className="hint">Loading…</p> : (
        <div className="design-approve">
          {p.nothingNew && <Banner tone="info">Nothing new to approve: the document and every screen are already approved.</Banner>}

          <section className="design-approve-section" aria-label="Document">
            <h3 className="design-approve-head">Document</h3>
            <div className="design-approve-row">
              <span className="design-approve-name">{p.document.title} v{p.head?.number}</span>
              {p.documentChanged
                ? <Status kind="review">{p.approved ? `New since v${p.approved.number}` : 'Never approved'}</Status>
                : <Status kind="approved">Already approved</Status>}
              <span className="spacer" />
              <LinkButton size="sm" onClick={() => go(onOpenDocument)}>{p.documentChanged && p.approved ? 'Review changes' : 'Open'}</LinkButton>
            </div>
          </section>

          <section className="design-approve-section" aria-label="Screens">
            <h3 className="design-approve-head">Screens <span className="design-approve-count">{changed.length ? `${changed.length} to approve · ${p.screens.length} in all` : `${p.screens.length}, all approved`}</span></h3>
            {p.screens.length === 0 ? <p className="hint">This design has no screens yet.</p> : (
              <table className="design-approve-table">
                <thead><tr><th scope="col">Screen</th><th scope="col">Version</th><th scope="col">State</th><th scope="col"><span className="sr-only">Compare</span></th></tr></thead>
                <tbody>
                  {p.screens.map(s => (
                    <tr key={s.screen} className={s.state === 'approved' ? 'is-unchanged' : undefined}>
                      <th scope="row">{s.title}{s.state !== 'approved' && s.summary && <span className="design-approve-summary">{s.summary}</span>}</th>
                      <td className="design-mono">{s.state === 'changed' ? `v${s.approvedVersion} → v${s.version}` : `v${s.version}`}</td>
                      <td>{s.state === 'approved' ? <span className="hint">Unchanged</span> : s.state === 'changed' ? <Status kind="review">Changed</Status> : <Status kind="draft">New</Status>}</td>
                      <td>{s.state === 'changed' && <LinkButton size="sm" onClick={() => go(() => onCompare(s.screen))}>Compare</LinkButton>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {p.draftNotes > 0 && (
            <Banner tone="info" actions={<LinkButton size="sm" onClick={() => go(onOpenNotes)}>Review notes</LinkButton>}>
              {p.draftNotes === 1 ? '1 note on these screens is' : `${p.draftNotes} notes on these screens are`} not sent to the Designer yet.
            </Banner>
          )}

          <section className="design-approve-section" aria-label="Roadmap items">
            <h3 className="design-approve-head">Roadmap items</h3>
            {p.items.length === 0 ? (
              <p className="hint">No specified roadmap step links to this design, so approving it marks nothing Designed. The Designer links steps with a design link.</p>
            ) : (
              <ul className="design-approve-items">
                {p.items.map(i => (
                  <li key={i.id}>
                    <Checkbox label={`Mark “${i.title}” Designed`} checked={mark.has(i.id)} disabled={i.missing.length > 0}
                      description={i.missing.length ? `Still needs ${i.missing.join(', ')}` : 'Specified · links to this design'}
                      onChange={e => setMark(cur => { const next = new Set(cur); if (e.target.checked) next.add(i.id); else next.delete(i.id); return next; })} />
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </Dialog>
  );
}
