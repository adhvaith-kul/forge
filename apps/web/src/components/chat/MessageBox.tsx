// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/ChatComposer.tsx
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { ArrowUp } from 'lucide-react';
import type { Project } from '#shared';
import { getComposerDraft, newClientId, setComposerDraft, subscribeComposerDrafts, type ComposerTarget } from '../../shell/composerDrafts.ts';
import type { OutgoingMessage } from '../../shell/studioRequests.ts';
import { FamilyIcon, PROVIDER_FAMILY } from '../BrandIcons.tsx';
import { Tooltip, cn, focusRing } from '../ui/index.ts';

/** Who a message can go to, in chip order. */
const RECIPIENTS: Array<{ role: ComposerTarget; label: string }> = [
  { role: 'pm', label: 'PM' },
  { role: 'architect', label: 'Architect' },
  { role: 'designer', label: 'Designer' },
];
/** Below this width the chips' models move to their tooltips (the `@max-[560px]` container rule). */
const NARROW_PX = 560;
const MAX_HEIGHT_PX = 220;

/** "PM", "PM and Architect", "PM, Architect and Designer". */
function nameList(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** The message box: text, recipients, send. The unsent message belongs to its initiative. */
export function MessageBox({
  initiativeId,
  project,
  running,
  onSend,
  focusSeq,
}: {
  initiativeId: string;
  project: Project;
  /** A reply is on its way: nothing can be sent until it is there. */
  running: boolean;
  /** Resolves to whether the message is stored (its replies may still have failed). */
  onSend: (initiativeId: string, message: OutgoingMessage) => Promise<boolean>;
  /** Each new value focuses the message box. */
  focusSeq: number;
}) {
  const draft = useSyncExternalStore(subscribeComposerDrafts, () => getComposerDraft(initiativeId));
  const { text, targets } = draft;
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
    const next = targets.includes(role) ? targets.filter((x) => x !== role) : [...targets, role];
    if (next.length > 0) setComposerDraft(initiativeId, { text, targets: next });
  }

  function submit(e?: FormEvent) {
    e?.preventDefault();
    if (running || !text.trim()) return;
    const clientId = draft.clientId ?? newClientId();
    setComposerDraft(initiativeId, { text: '', targets });
    void onSend(initiativeId, { text: text.trim(), targets, clientId }).then((stored) => {
      // Not sent as far as we know: give the text back, unless something new was typed meanwhile. Sent again
      // unchanged it is the same message, so it is never stored twice.
      if (!stored && getComposerDraft(initiativeId).text === '') setComposerDraft(initiativeId, { text, targets, clientId });
    });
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
        onChange={(e) => setComposerDraft(initiativeId, { text: e.target.value, targets })}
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
      <div className="flex h-10 items-center justify-between gap-2 px-2 pb-1.5">
        <div role="group" aria-label="Recipients" className="flex min-w-0 items-center gap-1">
          {RECIPIENTS.map(({ role, label }) => {
            const on = targets.includes(role);
            const cfg = project.settings.roles?.[role];
            const model = cfg?.model ?? 'Model not set';
            return (
              <Tooltip key={role} label={model} side="top" disabled={!narrow}>
                <button
                  type="button"
                  aria-pressed={on}
                  aria-label={`${label}, ${model}`}
                  onClick={() => toggle(role)}
                  className={cn(
                    'inline-flex h-7 min-w-0 items-center gap-1.5 rounded-full px-2 text-[12px] transition-colors',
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
        <Tooltip label="Wait for the current reply" side="top" disabled={!running}>
          <button
            type="submit"
            // Stays focusable while a reply is running, so its tooltip can say why it is off.
            aria-disabled={running || undefined}
            disabled={!running && !text.trim()}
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
