import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Collapsible } from '@base-ui/react/collapsible';
import { Check, ChevronRight, CircleAlert, History } from 'lucide-react';
import type { BlueprintDoc, BlueprintKind, BlueprintVersion } from '#shared';
import { api } from '../api.ts';
import { ActorLabel } from './BrandIcons.tsx';
import { Modal, ModalFooter } from './Modal.tsx';
import { Badge, Button, Field, Input, Notice, Select, Switch, Textarea, cn, focusRing } from './ui/index.ts';

export const DOC_KINDS: Array<{ id: BlueprintKind; label: string; hint: string }> = [
  { id: 'spec', label: 'Spec', hint: 'What we are building and why' },
  { id: 'design', label: 'Design', hint: 'UX, flows and visual direction' },
  { id: 'tech', label: 'Tech plan', hint: 'Architecture and module boundaries' },
  { id: 'memory', label: 'Memory', hint: 'Facts every agent should always know' },
  { id: 'decisions', label: 'Decisions', hint: 'Log of choices and their reasons' },
  { id: 'map', label: 'Map', hint: 'Where things live in the repo' },
];

/** Slugs become file names and URL keys: lowercase letters, digits and dashes, max 48 chars. */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Explicit, deterministic title → slug rule (lowercase, non-alphanumerics become single dashes). */
function slugFromTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
}

function ModalButtons({
  onCancel,
  busy,
  submitLabel,
  disabled,
  start,
}: {
  onCancel: () => void;
  busy: boolean;
  submitLabel: string;
  disabled?: boolean;
  start?: ReactNode;
}) {
  return (
    <ModalFooter start={start}>
      <Button onClick={onCancel}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={busy || disabled}>
        {busy ? 'Saving…' : submitLabel}
      </Button>
    </ModalFooter>
  );
}

function ErrorLine({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Notice tone="danger" role="alert">
      <CircleAlert className="mt-px" />
      <span>{message}</span>
    </Notice>
  );
}

export function NewDocModal({
  open,
  projectId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projectId: string;
  onClose: () => void;
  onCreated: (doc: BlueprintDoc) => void;
}) {
  const [kind, setKind] = useState<BlueprintKind>('spec');
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [content, setContent] = useState('');
  const [approve, setApprove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setKind('spec');
      setTitle('');
      setSlug('');
      setSlugTouched(false);
      setContent('');
      setApprove(false);
      setError(null);
    }
  }, [open]);

  const slugOk = SLUG_RE.test(slug);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!title.trim()) return setError('Give the doc a title.');
    if (!slugOk) return setError('Slug must be lowercase letters, numbers and dashes (max 48), starting with a letter or number.');
    if (!content.trim()) return setError('Write some content, even a single line.');
    setBusy(true);
    setError(null);
    try {
      const res = await api.saveBlueprintDoc(projectId, {
        kind,
        slug,
        title: title.trim(),
        content,
        summary: 'Created in Blueprint',
        approve,
      });
      onCreated(res.doc);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="New Blueprint doc" description="Saved to SQLite and synced to the repo’s .assembly-line folder once approved." wide>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3">
          <Field label="Kind" hint={DOC_KINDS.find((k) => k.id === kind)?.hint}>
            <Select
              aria-label="Kind"
              value={kind}
              onValueChange={setKind}
              options={DOC_KINDS.map((k) => ({ value: k.id, label: k.label }))}
            />
          </Field>
          <Field label="Title">
            <Input
              autoFocus
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (!slugTouched) setSlug(slugFromTitle(e.target.value));
              }}
              placeholder="e.g. Recipe Planner Spec"
            />
          </Field>
        </div>
        <Field label="Slug" aside={`${kind}/${slug || '…'}.md`}>
          <Input
            mono
            value={slug}
            onChange={(e) => {
              setSlug(e.target.value);
              setSlugTouched(true);
            }}
            aria-invalid={(slug !== '' && !slugOk) || undefined}
          />
        </Field>
        <Field label="Content" aside="Markdown">
          <Textarea
            rows={10}
            mono
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={'# Title\n\n…'}
          />
        </Field>
        <ErrorLine message={error} />
        <ModalButtons
          onCancel={onClose}
          busy={busy}
          submitLabel="Create doc"
          start={<Switch checked={approve} onCheckedChange={setApprove} label="Approve immediately" />}
        />
      </form>
    </Modal>
  );
}

export function NewMockupModal({
  open,
  projectId,
  docs,
  defaultDocId,
  onClose,
  onCreated,
}: {
  open: boolean;
  projectId: string;
  docs: BlueprintDoc[];
  defaultDocId: string | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [docId, setDocId] = useState('');
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [html, setHtml] = useState('');
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      const preferred = docs.find((d) => d.id === defaultDocId) ?? docs.find((d) => d.kind === 'design') ?? docs[0];
      setDocId(preferred?.id ?? '');
      setTitle('');
      setSlug('');
      setSlugTouched(false);
      setHtml('');
      setApproved(false);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!docId) return setError('Pick the Blueprint doc this screen belongs to.');
    if (!title.trim()) return setError('Give the screen a title.');
    if (!SLUG_RE.test(slug)) return setError('Slug must be lowercase letters, numbers and dashes.');
    setBusy(true);
    setError(null);
    try {
      await api.saveMockup(projectId, { docId, slug, title: title.trim(), html, summary: 'Created in Blueprint', approved });
      onCreated();
      onClose();
    } catch (err) {
      // The server runs validateMockupHtml; external URLs / @import are rejected with an explanation.
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New mockup screen"
      description="Self-contained HTML only: inline CSS and JS, data: URLs for images and fonts. No external requests."
      wide
    >
      <form onSubmit={submit} className="space-y-4">
        {docs.length === 0 && (
          <Notice tone="draft">
            <CircleAlert className="mt-px" />
            <span>Mockups attach to a Blueprint doc. Create a design doc first.</span>
          </Notice>
        )}
        <Field label="Belongs to">
          <Select
            aria-label="Belongs to"
            value={docId || null}
            placeholder="Choose a doc"
            onValueChange={setDocId}
            disabled={docs.length === 0}
            options={docs.map((d) => ({ value: d.id, label: d.title, detail: d.kind }))}
          />
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Screen title">
            <Input
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (!slugTouched) setSlug(slugFromTitle(e.target.value));
              }}
              placeholder="e.g. Weekly plan"
            />
          </Field>
          <Field label="Slug">
            <Input
              mono
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value);
                setSlugTouched(true);
              }}
            />
          </Field>
        </div>
        <Field label="HTML" aside="self-contained">
          <Textarea
            rows={11}
            mono
            value={html}
            onChange={(e) => {
              setHtml(e.target.value);
              if (error) setError(null);
            }}
            aria-invalid={error !== null || undefined}
            placeholder={'<!doctype html>\n<style>body{font-family:system-ui}</style>\n<h1>Hello</h1>'}
          />
        </Field>
        <ErrorLine message={error} />
        <ModalButtons
          onCancel={onClose}
          busy={busy}
          submitLabel="Save mockup"
          disabled={docs.length === 0}
          start={<Switch checked={approved} onCheckedChange={setApproved} label="Mark approved" />}
        />
      </form>
    </Modal>
  );
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** Collapsible version list for one doc (`GET /api/blueprint/:docId/versions`). */
export function VersionHistory({ doc }: { doc: BlueprintDoc }) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<BlueprintVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  // Reload when the doc changes or gains a version / approval while the panel is open.
  useEffect(() => {
    if (!open) return;
    let active = true;
    setError(null);
    api
      .listBlueprintVersions(doc.id)
      .then((res) => active && setVersions(res.versions))
      .catch((e) => active && setError((e as Error).message));
    return () => {
      active = false;
    };
  }, [open, doc.id, doc.version, doc.approvedVersion]);

  useEffect(() => {
    setVersions(null);
    setExpanded(null);
  }, [doc.id]);

  const sorted = versions ? [...versions].sort((a, b) => b.version - a.version) : null;

  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="rounded-lg border border-[var(--line)] bg-[var(--canvas)]">
      <Collapsible.Trigger
        className={cn(
          'group w-full h-9 flex items-center gap-2 px-3 text-xs font-medium rounded-lg transition-colors hover:bg-[var(--surface-hover)]',
          focusRing,
        )}
      >
        <ChevronRight className="size-3.5 text-[var(--ink-3)] transition-transform group-data-[panel-open]:rotate-90" />
        <History className="size-3.5 text-[var(--ink-3)]" />
        Version history
        <span className="font-mono font-normal text-[var(--ink-3)]">v{doc.version}</span>
      </Collapsible.Trigger>
      <Collapsible.Panel className="border-t border-[var(--line)]">
        {error && <div className="px-3 py-2 text-xs text-[var(--danger)]">{error}</div>}
        {!error && !sorted && <div className="px-3 py-2 text-xs text-[var(--ink-3)]">Loading…</div>}
        {sorted && sorted.length === 0 && <div className="px-3 py-2 text-xs text-[var(--ink-3)]">No versions yet.</div>}
        {sorted && sorted.length > 0 && (
          <ul className="divide-y divide-[var(--line)]">
            {sorted.map((v) => (
              <li key={v.id} className="px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono font-semibold">v{v.version}</span>
                    {v.approved ? (
                      <Badge tone="approved">
                        <Check /> approved
                      </Badge>
                    ) : (
                      <Badge tone="draft">draft</Badge>
                    )}
                    <span className="truncate text-[var(--ink-2)]">{v.summary}</span>
                  </div>
                  <div className="flex items-center gap-2 text-[11px] text-[var(--ink-3)]">
                    <ActorLabel raw={v.authorId} iconClassName="size-3" />
                    <span>{formatWhen(v.createdAt)}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2"
                      aria-expanded={expanded === v.id}
                      onClick={() => setExpanded((cur) => (cur === v.id ? null : v.id))}
                    >
                      {expanded === v.id ? 'Hide' : 'View'}
                    </Button>
                  </div>
                </div>
                {expanded === v.id && (
                  <pre className="mt-2 max-h-64 overflow-auto rounded-md border border-[var(--line)] bg-[var(--surface)] p-2.5 text-[11px] font-mono whitespace-pre-wrap">
                    {v.content}
                  </pre>
                )}
              </li>
            ))}
          </ul>
        )}
      </Collapsible.Panel>
    </Collapsible.Root>
  );
}
