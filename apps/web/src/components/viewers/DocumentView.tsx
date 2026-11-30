import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { BookOpen, History } from 'lucide-react';
import { blueprintFileOf, type BlueprintDoc, type Project } from '#shared';
import { api } from '../../api.ts';
import { docBlocked, runDocOp, subscribeBlueprintOps } from '../../shell/blueprintOps.ts';
import { dropDocDraft, failDocDraft, getDocDraft, keepDocDraft, subscribeDocDrafts } from '../../shell/docDrafts.ts';
import { extractHeadings, headingIdsByLine, type OutlineHeading } from '../../shell/outline.ts';
import { ActorLabel } from '../BrandIcons.tsx';
import { VersionHistory } from '../BlueprintForms.tsx';
import { Badge, Button, Notice, Textarea, Tooltip, cn } from '../ui/index.ts';
import { ErrorNotice, Md, relativeTime, useGuarded } from '../views/common.tsx';

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

/**
 * One Blueprint document: reading, editing (with the version-conflict notice), approving and, in the page
 * variant, the outline and version history. `panel` is the compact variant for the side panel.
 */
export function DocumentView({
  doc,
  project,
  variant,
  onRefresh,
  readOnly = false,
  onOpenFull,
}: {
  doc: BlueprintDoc;
  project: Project;
  variant: 'page' | 'panel';
  onRefresh: () => void;
  /** Shown elsewhere on screen with its actions: this one only reads. */
  readOnly?: boolean;
  onOpenFull?: () => void;
}) {
  const page = variant === 'page';
  const { error, setError, run } = useGuarded();
  /** A save or approval of this document (from any view of it) or a Sync is running. */
  const blocked = useSyncExternalStore(subscribeBlueprintOps, () => docBlocked(project.id, doc.id));
  /** The unsaved edit, shared by every view of this document; it outlives this view. */
  const draft = useSyncExternalStore(subscribeDocDrafts, () => (readOnly ? undefined : getDocDraft(doc.id)));
  const editing = draft !== undefined;
  /** Edit was clicked here, so the editor takes focus; a resumed edit leaves focus where the user put it. */
  const focusEditor = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  const needsApproval = doc.approvedVersion !== doc.version;
  /** A different version than the edit started from: an agent (or another session) wrote one meanwhile. */
  const updatedWhileEditing = editing && doc.version !== draft.baseVersion;

  const headings = useMemo(() => (page ? extractHeadings(doc.content) : []), [page, doc.content]);
  const headingIds = useMemo(() => headingIdsByLine(headings), [headings]);
  // The outline needs 2+ headings, and room beside the column (a docked panel may take it). While editing, its slot stays reserved so the column does not jump.
  const hasOutline = page && headings.length >= 2;

  // Bring a freshly opened history section into view (it sits below the document).
  useEffect(() => {
    if (historyOpen) historyRef.current?.scrollIntoView({ block: 'nearest', behavior: scrollBehavior() });
  }, [historyOpen]);

  function startEdit() {
    focusEditor.current = true;
    keepDocDraft(doc.id, { content: doc.content, baseVersion: doc.version });
  }

  /** The document moved on: the edit continues on the version it has now, with this text. Never happens by itself. */
  function continueOnCurrent(content: string) {
    keepDocDraft(doc.id, { content, baseVersion: doc.version });
    // The button that was clicked goes away.
    scrollRef.current?.querySelector('textarea')?.focus();
  }

  function save(approve: boolean) {
    if (draft === undefined) return;
    runDocOp(project.id, doc.id, async () => {
      await api.saveBlueprintDoc(project.id, {
        kind: doc.kind,
        slug: doc.slug,
        title: doc.title,
        content: draft.content,
        summary: approve ? 'Edited and approved in Blueprint' : 'Draft edit in Blueprint',
        approve,
        // The server refuses to write over a version this edit has not seen.
        baseVersion: draft.baseVersion,
      });
      // Exactly the text that was saved; also when this view has unmounted since.
      dropDocDraft(doc.id, draft);
      onRefresh();
    }).catch((e) => {
      failDocDraft(doc.id, draft, (e as Error).message);
      // It may have been refused because of a newer version.
      onRefresh();
    });
  }

  function goTo(heading: OutlineHeading) {
    scrollRef.current?.querySelector(`#${CSS.escape(heading.id)}`)?.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
  }

  const versionChip = (
    <Badge mono tone={needsApproval ? 'draft' : 'approved'}>
      {needsApproval
        ? doc.approvedVersion
          ? `v${doc.version} draft · v${doc.approvedVersion} approved`
          : `v${doc.version} draft`
        : `v${doc.version} approved`}
    </Badge>
  );

  const approve = needsApproval && (
    <Button
      size="sm"
      variant="primary"
      disabled={blocked}
      onClick={() =>
        void run(() =>
          runDocOp(project.id, doc.id, async () => {
            try {
              // The version on screen: the server refuses if a newer one was saved since.
              await api.approveBlueprintDoc(doc.id, doc.version);
            } finally {
              onRefresh();
            }
          }),
        )
      }
    >
      Approve v{doc.version}
    </Button>
  );

  const actions: ReactNode = readOnly ? null : editing ? (
    <>
      <Button size="sm" variant="ghost" disabled={blocked} onClick={() => dropDocDraft(doc.id)}>
        Cancel
      </Button>
      <Button size="sm" disabled={blocked || updatedWhileEditing} onClick={() => save(false)}>
        Save draft
      </Button>
      <Button size="sm" variant="primary" disabled={blocked || updatedWhileEditing} onClick={() => save(true)}>
        Save & approve
      </Button>
    </>
  ) : (
    <>
      {page && (
        <Button size="sm" variant="ghost" aria-expanded={historyOpen} onClick={() => setHistoryOpen((v) => !v)}>
          <History /> History
        </Button>
      )}
      <Button size="sm" disabled={blocked} onClick={startEdit}>
        Edit
      </Button>
      {approve}
    </>
  );

  const notices = (
    <>
      <ErrorNotice className={page ? 'mb-4' : 'mb-3'} message={error} onDismiss={() => setError(null)} />
      {/* That the document moved on is what the notice below is about. */}
      <ErrorNotice className={page ? 'mb-4' : 'mb-3'} message={updatedWhileEditing ? null : (draft?.saveError ?? null)} />
      {updatedWhileEditing && (
        <Notice
          tone="draft"
          role="status"
          className={page ? 'mb-4' : 'mb-3'}
          action={
            <span className="flex gap-1">
              <Button variant="ghost" size="sm" className="-my-1 h-6" disabled={blocked} onClick={() => continueOnCurrent(doc.content)}>
                Discard my edit
              </Button>
              <Button variant="ghost" size="sm" className="-my-1 h-6" disabled={blocked} onClick={() => continueOnCurrent(draft.content)}>
                Keep my edit
              </Button>
            </span>
          }
        >
          <span>Updated to v{doc.version} while you were editing</span>
        </Notice>
      )}
    </>
  );

  const body = editing ? (
    <Textarea
      autoFocus={focusEditor.current}
      rows={page ? 26 : 20}
      mono
      value={draft.content}
      // Read-only while a save (or Sync) is in flight: text typed after the request took the draft would be lost.
      readOnly={blocked}
      onChange={(e) => keepDocDraft(doc.id, { content: e.target.value, baseVersion: draft.baseVersion })}
      aria-label="Document content"
      className={cn('w-full', page ? 'text-[13px] leading-[1.6]' : 'text-xs')}
    />
  ) : (
    <Md
      className={cn('text-[var(--ink)]', page ? 'prose-al-page' : 'prose-al-panel')}
      headingIds={page ? headingIds : undefined}
    >
      {doc.content}
    </Md>
  );

  if (!page) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        {/* The document's own heading is its title (the tab names it too), so the bar carries only status and actions. */}
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--line)] px-4 py-2">
          {versionChip}
          <div className="flex-1" />
          {actions}
          {onOpenFull && (
            <Tooltip label="Open in Blueprint">
              <Button variant="ghost" size="icon-sm" aria-label="Open in Blueprint" onClick={onOpenFull}>
                <BookOpen />
              </Button>
            </Tooltip>
          )}
        </header>
        <div ref={scrollRef} data-panel-scroll className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {notices}
          {body}
        </div>
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="@container h-full min-h-0 overflow-y-auto">
      <div className={cn('mx-auto flex w-full items-start gap-8 py-8', hasOutline ? 'max-w-[768px] xl:@min-[960px]:max-w-[1000px]' : 'max-w-[768px]')}>
        <article className="min-w-0 max-w-[768px] flex-1 px-6">
          {/* File bar (GitHub's file view): the document's own heading is its title, the breadcrumb names it too. */}
          <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-[var(--line)] pb-3">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-3)]">
              <span className="min-w-0 break-all font-mono">{doc.repoFilePath ?? blueprintFileOf(doc)}</span>
              <span aria-hidden>·</span>
              <ActorLabel raw={doc.updatedBy} roles={project.settings.roles} iconClassName="size-3" />
              <span aria-hidden>·</span>
              <span>{relativeTime(doc.updatedAt)}</span>
              <span aria-hidden>·</span>
              {versionChip}
            </div>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">{actions}</div>
          </header>

          <div className="py-6">
            {notices}
            {body}
          </div>

          {historyOpen && !editing && (
            <div ref={historyRef}>
              <VersionHistory doc={doc} />
            </div>
          )}
        </article>

        {hasOutline && editing && <div aria-hidden className="hidden w-[200px] shrink-0 xl:@min-[960px]:block" />}
        {hasOutline && !editing && (
          <nav aria-label="Outline" className="sticky top-8 hidden w-[200px] shrink-0 xl:@min-[960px]:block">
            <ul className="max-h-[calc(100vh-8rem)] space-y-0.5 overflow-y-auto border-l border-[var(--line)] text-xs">
              {headings.map((h) => (
                <li key={h.id}>
                  <button
                    type="button"
                    onClick={() => goTo(h)}
                    className={cn(
                      'block w-full truncate rounded-sm py-1 pr-2 text-left leading-snug text-[var(--ink-3)] transition-colors hover:text-[var(--ink)] focus-visible:text-[var(--ink)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--ink)]',
                      h.level === 3 ? 'pl-6' : 'pl-3',
                    )}
                  >
                    {h.text}
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        )}
      </div>
    </div>
  );
}
