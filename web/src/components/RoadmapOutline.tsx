// The roadmap outline under Plan in the sidebar (docs/DESIGN.md → Roadmap outline): phases, the current phase's
// features, unseen changes. A row opens Plan with that item's details; the change badge opens Plan's change list.
import { useEffect, useMemo, useState } from 'react';
import { loadRoadmap, openRoadmapChangesInPlan, openRoadmapItem, readPref, useStore, writePref } from '../store.ts';
import { outlineRows, togglePhase, type OutlinePrefs } from '../roadmapOutline.ts';
import { keysOf } from '../shortcuts.ts';
import { LinkButton, RowButton, Twisty, cx } from '../ui/index.ts';
import { STATUS_LABEL, glyph } from './Roadmap.tsx';

export function RoadmapOutline({ projectId }: { projectId: string }) {
  const data = useStore(s => s.roadmap);
  const hidden = useStore(s => s.outlineHidden);
  const selected = useStore(s => (s.appView === 'roadmap' ? s.roadmapSelected : null));
  const key = `outline.${projectId}`;
  const [prefs, setPrefs] = useState<OutlinePrefs>(() => readPref<OutlinePrefs>(key, { open: [], closed: [] }));
  useEffect(() => setPrefs(readPref<OutlinePrefs>(key, { open: [], closed: [] })), [key]);
  useEffect(() => { if (!data) void loadRoadmap().catch(() => {}); }, [data, projectId]);
  const changed = useMemo(() => new Set((data?.unseen ?? []).map(e => e.itemId)), [data]);
  const rows = useMemo(() => outlineRows(data?.tree ?? [], prefs, changed), [data, prefs, changed]);
  if (hidden || !data || !rows.length) return null;
  const toggle = (id: string, expanded: boolean) => { const next = togglePhase(prefs, id, expanded); setPrefs(next); writePref(key, next); };
  const unseen = data.unseen.length;
  return (
    <div className="rm-outline" aria-label={`Roadmap outline (${keysOf('app.outline')} hides it)`} role="group">
      {unseen > 0 && (
        <LinkButton size="sm" className="rm-ol-changes" onClick={openRoadmapChangesInPlan} data-tip="Changes since you last looked · open them in Plan">
          ● {unseen} change{unseen === 1 ? '' : 's'}
        </LinkButton>
      )}
      <ul className="rm-ol-list">
        {rows.map(r => (
          <li key={r.id} className={cx('rm-ol-item', `is-${r.level}`)}>
            {r.expandable
              ? <LinkButton size="sm" className="rm-ol-twisty" aria-expanded={r.expanded} aria-label={`${r.expanded ? 'Hide' : 'Show'} the features of ${r.title}`}
                  onClick={() => toggle(r.id, r.expanded)}><Twisty open={r.expanded} /></LinkButton>
              : <span className="rm-ol-twisty" aria-hidden="true" />}
            <RowButton className="rm-ol-row" current={selected === r.id} onClick={() => openRoadmapItem(r.id)}
              data-tip={`${STATUS_LABEL[r.status]} · ${r.progress.done}/${r.progress.total} steps done · open in Plan`}>
              <span className={cx('rm-ol-glyph', `st-${r.status}`)} aria-hidden="true">{glyph(r.level, r.status)}</span>
              <span className="rm-ol-title">{r.title}</span>
              {r.changed && <span className="rm-ol-dot" aria-label="changed since you looked">●</span>}
              <span className="rm-ol-progress">{r.progress.done}/{r.progress.total}</span>
            </RowButton>
          </li>
        ))}
      </ul>
    </div>
  );
}
