// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/ChatComposer.tsx
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChatComposer } from '@namay-foundry/chat';
import { ATTACHMENT_ACCEPT, type Project } from '#shared';
import { attachmentSendBlock, composerAttachments } from '../../shell/composerAttachments.ts';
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
  // The thread's attachments: the store uploads them, whichever thread is on screen.
  const attachments = useSyncExternalStore(composerAttachments.subscribe, () => composerAttachments.get(threadId));
  const attachmentNotice = useSyncExternalStore(composerAttachments.subscribe, () => composerAttachments.notice(threadId));
  /** Why the uploaded attachments would not survive this window. */
  const filesKeptHere = useSyncExternalStore(composerAttachments.subscribe, () => composerAttachments.keptHere(threadId));
  /**
   * Why nothing can be sent now: a reply on its way, a full list, then more attachments than a message takes (windows
   * that attached at once), or attachments still uploading or failed.
   */
  const wait = running ? 'Wait for the current reply' : full ? 'Too many unsent messages: send or discard one first' : attachmentSendBlock(attachments);
  const boxRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLTextAreaElement>(null);
  const seenFocus = useRef(focusSeq);
  const [narrow, setNarrow] = useState(false);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const sizes = new ResizeObserver(() => setNarrow(box.clientWidth < NARROW_PX));
    sizes.observe(box);
    return () => sizes.disconnect();
  }, []);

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

  /** Text, attachments or both (the composer sends only when there is something and nothing is uploading). */
  function submit() {
    if (wait !== null) return;
    const message = outgoing.send(threadId, new Date().toISOString(), targets);
    if (message) onSend(threadId, message);
  }

  const recipients = (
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
  );

  return (
    <div ref={boxRef} className="cc-root al-chat al-composer @container w-full">
      <ChatComposer
        value={text}
        onChange={(next) => setComposerDraft(threadId, { text: next, targets }, home)}
        onSend={submit}
        sendBlockedReason={wait ?? undefined}
        placeholder={`Message ${nameList(targets.map((t) => RECIPIENTS.find((r) => r.role === t)!.label))}`}
        inputRef={ref}
        extras={recipients}
        notice={
          (keptHere !== null || filesKeptHere !== null) && (
            <p role="status" className="px-4 pb-1.5 text-[11.5px] leading-snug text-[var(--draft)]">
              Kept in this window only:{' '}
              {keptHere === 'full'
                ? `${MAX_DRAFTS} unsent messages. Send or discard one.`
                : keptHere !== null
                  ? 'this browser cannot store it.'
                  : filesKeptHere === 'copy'
                    ? 'this browser cannot store a copy of an attached file.'
                    : 'this browser cannot store the attachments.'}
            </p>
          )
        }
        // The message box shows the thread's attachments; the thread around it takes drops (see `AttachmentDropZone`).
        attachments={attachments}
        onAddFiles={(files) => composerAttachments.addFiles(threadId, files, home)}
        onAddPastedText={(pasted) => composerAttachments.addPastedText(threadId, pasted, home, targets)}
        onRemoveAttachment={(id) => composerAttachments.remove(threadId, id)}
        onRetryAttachment={(id) => composerAttachments.retry(threadId, id)}
        attachmentNotice={attachmentNotice}
        onDismissAttachmentNotice={() => composerAttachments.dismissNotice(threadId)}
        accept={ATTACHMENT_ACCEPT}
        acceptDrop={false}
      />
    </div>
  );
}
