// A document read section by section (docs/DESIGN.md → Documents): the parts the spec (Define) and the documents in
// the stages' outputs (Design's Document, Plan's Technical design) share — the text cut at its headings, the outline,
// "n changed ▾", each section's link (GitHub's heading anchors: Copy link → …?doc=<id>#<anchor>) and the owner's notes
// on sections (B4; Figma's comments, like Design's notes on screens): Add note on a section, Notes n in the output's
// bar, and the Notes panel beside the document. Sections, paths and anchors come from specSections.ts (exact rules).
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  NOTE_KINDS, addNoteOn, attempt, clearSectionFocus, loadSectionNotes, sectionLink, setSectionNotesOpen, setState, toast, useStore,
} from '../store.ts';
import type { DocDetail, Participant, SectionChanges, SectionNote } from '../types.ts';
import { Button, EmptyState, Icon, IconButton, LinkButton, Menu, MenuGroup, MenuItem, RowButton, cx } from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { plainTitle, sectionName, sectionSlugs, specBlocks, specSections } from '../specSections.ts';
import { scrollMotion } from '../theme.ts';
import { timeLabel } from '../lib.ts';
import { is, keysOf } from '../shortcuts.ts';

export type DocStage = 'define' | 'design' | 'plan';
const versionsLabel = (v: number[]) => `v${v.join(', v')}`;
/** A stable empty list: a store selector must return the same value while nothing changed (a new [] re-renders forever). */
const NO_NOTES: SectionNote[] = [];

/** Copy a section's link (…?doc=<id>#<anchor>) to the clipboard. */
export function copySectionLink(stage: DocStage, documentId: string, slug: string) {
  void attempt(async () => { await navigator.clipboard.writeText(sectionLink(stage, documentId, slug)); toast('Link copied', 'info'); });
}

/** Scroll a document's section into view (exact path, or the anchor) and mark it briefly; false when it is not there. */
export function scrollToSection(root: HTMLElement | null, by: { paths?: string[]; slug?: string }, flash = true) {
  if (!root) return false;
  const els = by.slug ? [root.querySelector<HTMLElement>(`[data-slug="${CSS.escape(by.slug)}"]`)]
    : (by.paths ?? []).map(p => root.querySelector<HTMLElement>(`[data-path="${CSS.escape(p)}"]`));
  const found = els.filter((e): e is HTMLElement => !!e);
  if (!found.length) return false;
  found[0].scrollIntoView({ behavior: scrollMotion(), block: 'start' });
  if (flash) for (const el of found) { el.classList.remove('is-flash'); void el.offsetWidth; el.classList.add('is-flash'); }
  return true;
}

/** A section link opened (store.sectionFocus): once this document is shown, scroll to the anchor; say so when it is gone. */
export function useSectionFocus(documentId: string, root: React.RefObject<HTMLElement | null>, ready: boolean) {
  const focus = useStore(s => s.sectionFocus);
  useEffect(() => {
    if (!focus || focus.documentId !== documentId || !ready) return;
    clearSectionFocus();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!scrollToSection(root.current, { slug: focus.slug })) toast(`That section (#${focus.slug}) is not in the latest version of this document.`, 'info');
    }));
  }, [focus, documentId, ready, root]);
}

/** "3 changed ▾": the recorded sections changed since the approved version; each one scrolls the document to it. */
export function ChangedSections({ changes, approvedNumber, onPick }: { changes: SectionChanges | null; approvedNumber: number; onPick: (path: string) => void }) {
  const list = changes?.sections ?? [];
  if (!list.length) return <span className="spec-changed-text" data-tip={`Changed since version ${approvedNumber}`}>Changed</span>;
  const gone = list.filter(s => !s.inHead);
  return (
    <Menu label="Changed sections" placement="bottom-start" width={320} trigger={({ triggerProps }) => (
      <Button size="sm" variant="more" {...triggerProps} className="spec-changed" aria-label={`${list.length} section${list.length === 1 ? '' : 's'} changed since version ${approvedNumber}`}
        data-tip={`Sections changed since version ${approvedNumber}`}>{`${list.length} changed`}</Button>
    )}>
      {() => <>
        <MenuGroup label={`Since version ${approvedNumber}`}>
          {list.filter(s => s.inHead).map(s => (
            <MenuItem key={s.path} onSelect={() => onPick(s.path)} secondary={versionsLabel(s.versions)}
              description={s.change === 'added' ? 'New section' : undefined}>{sectionName(s.path)}</MenuItem>
          ))}
        </MenuGroup>
        {gone.length > 0 && <MenuGroup label="No longer in the document">
          {gone.map(s => <MenuItem key={s.path} onSelect={() => {}} disabled secondary={versionsLabel(s.versions)}>{sectionName(s.path)}</MenuItem>)}
        </MenuGroup>}
      </>}
    </Menu>
  );
}

/** The headings of the shown version; a changed one is marked; hovering a row offers Copy link (its anchor). */
export function DocOutline({ content, changes, onPick, link }: {
  content: string; changes: SectionChanges | null; onPick: (path: string) => void; link?: (slug: string) => void;
}) {
  const secs = useMemo(() => specSections(content), [content]);
  const slugs = useMemo(() => sectionSlugs(secs), [secs]);
  const changed = useMemo(() => new Map((changes?.sections ?? []).map(s => [s.path, s])), [changes]);
  if (secs.length < 2) return <nav className="spec-outline is-empty" aria-label="Outline" />;
  const min = Math.min(...secs.map(s => s.level));
  return (
    <nav className="spec-outline" aria-label="Outline">
      <p className="spec-outline-label">Outline</p>
      <ul>
        {secs.map((s, i) => {
          const c = changed.get(s.path);
          return (
            <li key={`${s.start}`} className="spec-outline-item">
              <RowButton className={cx('spec-outline-row', `depth-${Math.min(3, s.level - min)}`, c && 'is-changed')} onClick={() => onPick(s.path)}
                aria-label={`${plainTitle(s.title)}${c ? `, ${c.change === 'added' ? 'added' : 'changed'} in ${versionsLabel(c.versions)}` : ''}`}
                data-tip={c ? `${c.change === 'added' ? 'Added' : 'Changed'} in ${versionsLabel(c.versions)}` : undefined}>
                <span className="spec-outline-text">{plainTitle(s.title)}</span>
                {c && <span className="spec-mark" aria-hidden="true" />}
              </RowButton>
              {link && <IconButton size="sm" icon="link" className="spec-outline-link" label={`Copy link to “${plainTitle(s.title)}”`} onClick={() => link(slugs[i])} />}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * The document, one block per section (cut exactly at its headings). Each section carries its exact path and anchor;
 * changed ones a rule and their versions. With `tools`, a section's heading shows Copy link and Add note on hover or
 * focus, and its open-note count always.
 */
export function DocText({ content, changes, tools, className }: {
  content: string; changes: SectionChanges | null; className?: string;
  tools?: { onLink: (slug: string) => void; onNote?: (path: string) => void; notes?: Map<string, number>; onShowNotes?: (path: string) => void };
}) {
  const blocks = useMemo(() => specBlocks(content), [content]);
  const slugs = useMemo(() => sectionSlugs(blocks.flatMap(b => (b.section ? [b.section] : []))), [blocks]);
  const changed = useMemo(() => new Map((changes?.sections ?? []).map(s => [s.path, s])), [changes]);
  if (!content.trim()) return <article className={cx('spec-text doc-content doc-prose', className)}><p className="muted">This document is empty. Choose Edit to start writing.</p></article>;
  let n = 0;
  return (
    <article className={cx('spec-text doc-content doc-prose', className)}>
      {blocks.map((b, i) => {
        const c = changed.get(b.path);
        const slug = b.section ? slugs[n++] : undefined;
        const count = tools?.notes?.get(b.path) ?? 0;
        const name = b.section ? plainTitle(b.section.title) : 'the top of the document';
        return (
          <section key={`${i}:${b.path}`} className={cx('spec-sec', c && 'is-changed', tools && b.section && 'has-tools')} data-path={b.path} data-slug={slug}
            id={slug ? `sec-${slug}` : undefined}>
            {(c || (tools && b.section)) && (
              <span className="spec-sec-meta">
                {tools && b.section && <span className={cx('spec-sec-tools', count > 0 && 'has-notes')}>
                  {count > 0 && tools.onShowNotes && <Button size="sm" className="spec-sec-notes" onClick={() => tools.onShowNotes!(b.path)}
                    aria-label={`${count} open note${count === 1 ? '' : 's'} on “${name}”`} data-tip="Show the notes on this section"><Icon name="note" size={14} />{count}</Button>}
                  <IconButton size="sm" icon="link" label={`Copy link to “${name}”`} onClick={() => tools.onLink(slug!)} />
                  {tools.onNote && <IconButton size="sm" icon="note" label={`Add a note on “${name}”`} onClick={() => tools.onNote!(b.path)} />}
                </span>}
                {c && <span className="spec-sec-tag">{c.change === 'added' ? 'Added' : 'Changed'} in {versionsLabel(c.versions)}</span>}
              </span>
            )}
            <Markdown text={b.text} />
          </section>
        );
      })}
    </article>
  );
}

/** The selected document's open notes per section path (store.sectionNotes), for the counts on its sections. */
export function useOpenNoteCounts(documentId: string) {
  const notes = useStore(s => (s.sectionNotes?.documentId === documentId ? s.sectionNotes.notes : null));
  return useMemo(() => {
    const m = new Map<string, number>();
    for (const x of notes ?? []) if (x.status === 'open') m.set(x.section, (m.get(x.section) ?? 0) + 1);
    return m;
  }, [notes]);
}

/** "Notes n" in the output's bar (Design's Notes button): opens and closes the panel; n = open notes. */
export function NotesButton({ documentId }: { documentId: string }) {
  const open = useStore(s => s.sectionNotesOpen);
  const count = useStore(s => (s.sectionNotes?.documentId === documentId ? s.sectionNotes.notes.filter(n => n.status === 'open').length : 0));
  return (
    <Button size="sm" pressed={open} className="design-notes-btn doc-notes-btn" onClick={() => setSectionNotesOpen(!open)}
      aria-label={`Notes${count ? `, ${count} open` : ''}`} data-tip={open ? 'Hide the notes' : 'Your notes on sections; the lead agent sees the open ones'}>
      <Icon name="note" size={14} /><span className="design-notes-word">Notes</span>{count > 0 && <span className="seg-count">{count}</span>}
    </Button>
  );
}

/**
 * A document's scroll area with the Notes panel beside it (Design's Notes panel; 320px, below the document in a narrow
 * output) when the panel is open and the selected document takes notes (spec, technical design).
 */
export function WithSectionNotes({ children, people }: { children: ReactNode; people?: Map<string, Participant> }) {
  const open = useStore(s => s.sectionNotesOpen);
  const detail = useStore(s => s.docDetail);
  const selected = useStore(s => s.selectedDocId);
  const doc = detail && detail.document.id === selected && NOTE_KINDS.includes(detail.document.kind) ? detail : null;
  const shown = open && !!doc;
  return (
    <div className={cx('doc-notes-layout', shown && 'has-notes')}>
      {children}
      {shown && <aside className="design-notes-panel doc-notes-panel" aria-label="Notes on sections"><SectionNotesPanel detail={doc} people={people} /></aside>}
    </div>
  );
}

/** The Notes panel: a box on the chosen section, then the open notes (each opens its section), then the resolved ones. */
function SectionNotesPanel({ detail, people }: { detail: DocDetail; people?: Map<string, Participant> }) {
  const docId = detail.document.id;
  const notes = useStore(s => (s.sectionNotes?.documentId === docId ? s.sectionNotes.notes : NO_NOTES));
  const target = useStore(s => (s.noteTarget?.documentId === docId ? s.noteTarget.section : null));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (target !== null) requestAnimationFrame(() => input.current?.focus()); }, [target]);
  const reload = () => void loadSectionNotes(docId).catch(() => {});
  const open = notes.filter(n => n.status === 'open');
  const resolved = notes.filter(n => n.status === 'resolved').slice().reverse();
  const go = (path: string) => scrollToSection(document.querySelector('.doc-notes-layout'), { paths: [path] });
  const who = (n: SectionNote) => n.resolvedBy === 'owner' ? 'you' : people?.get(n.resolvedBy ?? '')?.name ?? 'the lead agent';

  const add = async () => {
    if (target === null || !text.trim()) return;
    setBusy(true);
    const ok = await attempt(() => api.addSectionNote(docId, target, text));
    setBusy(false);
    if (ok) { setText(''); setState({ noteTarget: null }); reload(); }
  };
  const update = async (id: string, b: { text: string } | { status: 'open' | 'resolved' }) => { if (await attempt(() => api.updateSectionNote(id, b))) { setEditing(null); reload(); } };
  const remove = async (id: string) => { if (await attempt(() => api.deleteSectionNote(id))) reload(); };

  return (
    <div className="design-notes">
      <div className="design-notes-body">
        {target !== null ? (
          <form className="design-note-form" onSubmit={e => { e.preventDefault(); void add(); }}>
            <label className="design-note-label" htmlFor="section-note-input">Note on <strong>{sectionName(target)}</strong> · v{detail.head.number}</label>
            <textarea id="section-note-input" ref={input} className="control design-note-input" value={text} rows={3} maxLength={2000}
              placeholder="What should change in this section?" onChange={e => setText(e.target.value)}
              onKeyDown={e => {
                if (is('design.saveNote', e)) { e.preventDefault(); void add(); }
                if (is('composer.cancel', e)) { e.stopPropagation(); setState({ noteTarget: null }); }
              }} />
            <div className="design-note-actions">
              <span className="hint">The lead agent sees open notes. {keysOf('design.saveNote')} adds.</span>
              <Button size="sm" onClick={() => setState({ noteTarget: null })}>Cancel</Button>
              <Button size="sm" type="submit" disabled={!text.trim()} loading={busy}>Add note</Button>
            </div>
          </form>
        ) : <p className="hint design-notes-hint">Choose Add note on a section to write one. Each note keeps its section and the version it was written on.</p>}

        <section className="design-notes-section" aria-label="Open notes">
          <h3 className="design-col-head"><span>Open</span><span className="design-col-head-count">{open.length}</span></h3>
          {open.length === 0 ? <p className="design-col-empty">No open notes.</p> : (
            <ul className="design-note-list">
              {open.map(n => (
                <li key={n.id} className="design-note">
                  <LinkButton size="sm" className="design-note-ref" onClick={() => go(n.section)}>{sectionName(n.section)} · v{n.versionNumber}</LinkButton>
                  {editing?.id === n.id ? (
                    <form className="design-note-form" onSubmit={e => { e.preventDefault(); void update(n.id, { text: editing.text }); }}>
                      <textarea className="control design-note-input" autoFocus rows={3} value={editing.text} aria-label="Edit note"
                        onChange={e => setEditing({ id: n.id, text: e.target.value })}
                        onKeyDown={e => {
                          if (is('composer.cancel', e)) { e.stopPropagation(); setEditing(null); }
                          if (is('design.saveNote', e)) { e.preventDefault(); void update(n.id, { text: editing.text }); }
                        }} />
                      <div className="design-note-actions"><span className="spacer" />
                        <Button size="sm" onClick={() => setEditing(null)}>Cancel</Button>
                        <Button size="sm" type="submit" disabled={!editing.text.trim()}>Save</Button>
                      </div>
                    </form>
                  ) : (
                    <div className="design-note-row">
                      <p className="design-note-text">{n.text}</p>
                      <IconButton size="sm" icon="check" label="Resolve note" onClick={() => void update(n.id, { status: 'resolved' })} />
                      <IconButton size="sm" icon="edit" label="Edit note" onClick={() => setEditing({ id: n.id, text: n.text })} />
                      <IconButton size="sm" icon="close" label="Delete note" onClick={() => void remove(n.id)} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        {resolved.length > 0 && (
          <section className="design-notes-section" aria-label="Resolved notes">
            <h3 className="design-col-head"><LinkButton size="sm" aria-expanded={showResolved} onClick={() => setShowResolved(v => !v)}>Resolved</LinkButton>
              <span className="design-col-head-count">{resolved.length}</span></h3>
            {showResolved && <ul className="design-note-list is-sent">
              {resolved.map(n => (
                <li key={n.id} className="design-note">
                  <span className="design-note-ref-text">{sectionName(n.section)} · resolved by {who(n)}{n.resolvedAt ? ` · ${timeLabel(n.resolvedAt)}` : ''}</span>
                  <div className="design-note-row">
                    <p className="design-note-text">{n.text}{n.resolution ? <><br /><span className="hint">{n.resolution}</span></> : null}</p>
                    <Button size="sm" onClick={() => void update(n.id, { status: 'open' })}>Reopen</Button>
                  </div>
                </li>
              ))}
            </ul>}
          </section>
        )}
      </div>
    </div>
  );
}

/** Add note on a section: the panel opens with its box on that section. */
export const noteOn = (documentId: string) => (path: string) => addNoteOn(documentId, path);
