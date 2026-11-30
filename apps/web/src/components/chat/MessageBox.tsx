// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/ChatComposer.tsx
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ArrowUp } from 'lucide-react';
import type { Project } from '#shared';
import {
  EMPTY_COMPOSER,
  MAX_DRAFTS,
  composerDrafts,
  getComposerDraft,
  setComposerDraft,
  subscribeComposerDrafts,
  type ComposerDraft,
  type ComposerTarget,
} from '../../shell/composerDrafts.ts';
import { outgoing } from '../../shell/outgoing.ts';
import type { OutgoingMessage } from '../../shell/studioRequests.ts';
import { FamilyIcon, PROVIDER_FAMILY } from '../BrandIcons.tsx';
import { Tooltip, cn, focusRing } from '../ui/index.ts';

/** Who a message can go to, in chip order. */
const RECIPIENTS: Array<{ role: ComposerTarget; label: string }> = [
  { role: 'pm', label: 'PM' },
  { role: 'architect', label: 'Architect' },
  { role: 'designer', label: 'Designer' },
];
/** A side chat's message box before anything was written in it. */
const EMPTY_FOR: Record<ComposerTarget, ComposerDraft> = {
  pm: { text: '', targets: ['pm'] },
  architect: { text: '', targets: ['architect'] },
  designer: { text: '', targets: ['designer'] },
};
/** Below this width the chips' models move to their tooltips (the `@max-[560px]` container rule). */
const NARROW_PX = 560;
const MAX_HEIGHT_PX = 220;

/** "PM", "PM and Architect", "PM, Architect and Designer". */
function nameList(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The message box: text, recipients, send. The unsent message belongs to its thread (an initiative or a side chat). */
export function MessageBox({
  threadId,
  initiativeId,
  project,
  running,
  onSend,
  focusSeq,
  single,
}: {
  threadId: string;
  /** Whose main thread it is, or stands beside. */
  initiativeId: string;
  project: Project;
  /** A reply is on its way: nothing can be sent until it is there. */
  running: boolean;
  /** Sends a message that has just become outgoing (see `shell/outgoing.ts`); the box is empty by then. */
  onSend: (threadId: string, message: OutgoingMessage) => void;
  /** Each new value focuses the message box. */
  focusSeq: number;
  /** Exactly one recipient: `role`, or another one picked here while it is not `fixed`. */
  single?: { role: ComposerTarget; fixed: boolean };
}) {
  const empty = single ? EMPTY_FOR[single.role] : EMPTY_COMPOSER;
  const draft = useSyncExternalStore(subscribeComposerDrafts, () => getComposerDraft(threadId, empty));
  const { text } = draft;
  const targets = single?.fixed ? empty.targets : draft.targets;
  const home = { projectId: project.id, initiativeId };
  const full = useSyncExternalStore(outgoing.subscribe, outgoing.full);
  /** Why the text would not survive this window. */
  const keptHere = useSyncExternalStore(subscribeComposerDrafts, () => composerDrafts.keptHere(threadId));
  /** Why nothing can be sent now, whatever the box says. */
  const wait = running ? 'Wait for the current reply' : full ? 'Too many unsent messages: send or discard one first' : null;
  const formRef = useRef<HTMLFormElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const seenFocus = useRef(focusSeq);
  const [narrow, setNarrow] = useState(false);

  useLayoutEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const sizes = new ResizeObserver(() => setNarrow(form.clientWidth < NARROW_PX));
    sizes.observe(form);
    return () => sizes.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [text, narrow]);

  useEffect(() => {
    if (focusSeq === seenFocus.current) return;
    seenFocus.current = focusSeq;
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [focusSeq]);

  function toggle(role: ComposerTarget) {
    const next = single ? [role] : targets.includes(role) ? targets.filter((x) => x !== role) : [...targets, role];
    if (next.length > 0) setComposerDraft(threadId, { text, targets: next }, home);
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (wait !== null) return;
    const message = outgoing.send(threadId, new Date().toISOString(), targets);
    if (message) onSend(threadId, message);
  }

  return (
    <form
      ref={formRef}
      onSubmit={submit}
      className="@container w-full rounded-[20px] border border-[var(--line-strong)] bg-[var(--surface-elevated)] transition-[border-color] focus-within:border-[color-mix(in_oklab,var(--line-strong),var(--ink-3)_45%)]"
    >
      <textarea
        ref={ref}
        rows={2}
        value={text}
        onChange={(e) => setComposerDraft(threadId, { text: e.target.value, targets }, home)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
        placeholder={`Message ${nameList(targets.map((t) => RECIPIENTS.find((r) => r.role === t)!.label))}`}
        aria-label="Message"
        className="block max-h-[220px] w-full resize-none bg-transparent px-4 pb-1 pt-3 text-[14px] leading-[22px] text-[var(--ink)] placeholder:text-[var(--ink-3)] focus:outline-none"
      />
      {keptHere !== null && (
        <p role="status" className="px-4 pb-1.5 text-[11.5px] leading-snug text-[var(--draft)]">
          Kept in this window only: {keptHere === 'full' ? `${MAX_DRAFTS} unsent messages. Send or discard one.` : 'this browser cannot store it.'}
        </p>
      )}
      <div className="flex h-10 items-center justify-between gap-2 px-2 pb-1.5">
        <div role="group" aria-label={single ? 'Recipient' : 'Recipients'} className="flex min-w-0 items-center gap-1">
          {RECIPIENTS.filter(({ role }) => !single?.fixed || role === single.role).map(({ role, label }) => {
            const on = targets.includes(role);
            const cfg = project.settings.roles?.[role];
            const model = cfg?.model ?? 'Model not set';
            return (
              <Tooltip key={role} label={model} side="top" disabled={!narrow}>
                <button
                  type="button"
                  aria-pressed={on}
                  aria-label={`${label}, ${model}`}
                  // Fixed: says who answers, and (narrow) which model; there is nothing to switch.
                  aria-disabled={single?.fixed || undefined}
                  onClick={() => !single?.fixed && toggle(role)}
                  className={cn(
                    'inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2 text-[12px] transition-colors aria-disabled:cursor-default',
                    focusRing,
                    on ? 'bg-[var(--sel-bg)] text-[var(--ink)]' : 'text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-2)]',
                  )}
                >
                  <FamilyIcon family={cfg ? PROVIDER_FAMILY[cfg.provider] : 'fake'} className="size-3.5 shrink-0" />
                  <span className="shrink-0">{label}</span>
                  <span className="truncate font-mono text-[11px] text-[var(--ink-3)] @max-[560px]:hidden">{model}</span>
                </button>
              </Tooltip>
            );
          })}
        </div>
        <Tooltip label={wait ?? ''} side="top" disabled={wait === null}>
          <button
            type="submit"
            // Stays focusable while nothing can be sent, so its tooltip can say why it is off.
            aria-disabled={wait !== null || undefined}
            disabled={wait === null && !text.trim()}
            aria-label="Send"
            className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--ink)] text-[var(--canvas)] transition-opacity disabled:opacity-30 aria-disabled:cursor-default aria-disabled:opacity-30',
              focusRing,
            )}
          >
            <ArrowUp className="size-4" />
          </button>
        </Tooltip>
      </div>
    </form>
  );
}
