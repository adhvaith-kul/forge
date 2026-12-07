// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/MessagesTimeline.tsx
import { useState, type ReactNode } from 'react';
import { ArrowRight, ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import type { ModelFamily, Project, RailUpdateMeta, StudioMessage, TurnReceipt } from '#shared';
import { formatDuration, formatMessageTime } from '../../shell/duration.ts';
import { formatCost, formatTokens, readRailUpdate, readReceipt, receiptTokens, receiptTools } from '../../shell/receipt.ts';
import { ActorIcon, actorFamily, familyOfProvider, formatActor } from '../BrandIcons.tsx';
import { CopyButton } from '../CopyButton.tsx';
import { Button, Tooltip, cn, focusRing } from '../ui/index.ts';
import { Working } from './Working.tsx';

// What this app puts around the messages `@namay-foundry/chat` draws: who wrote them, their receipts, their actions. The
// message itself (bubble, markdown, tool calls) is the library's.

/** A full-width row ruled off from the reply below it ("Worked for 32s", "Working 12s"). */
const foldRow = 'flex w-full items-center gap-1 border-b border-[var(--line)] pb-2 pt-1 text-left text-[12px] text-[var(--ink-3)] tabular-nums';

/** When the message was written, and a copy button. Shown on hover and keyboard focus, and always on touch. */
export function MessageMeta({ message, className }: { message: StudioMessage; className?: string }) {
  const at = new Date(message.createdAt);
  return (
    <div className={cn('al-on-demand flex h-6 items-center gap-1.5 text-[11px] text-[var(--ink-3)] tabular-nums', className)}>
      <time dateTime={message.createdAt} title={at.toLocaleString()}>
        {formatMessageTime(message.createdAt, new Date())}
      </time>
      {/* An attachment-only message has no text to copy. */}
      {message.text !== '' && <CopyButton text={message.text} label="Copy message" />}
    </div>
  );
}

/** What it takes to send a user's own message again, change it or give it up. */
export interface UnsentControls {
  /** `off` says why it cannot be done now; absent where there was no attempt. */
  retry?: { off: string | null; run: () => void };
  edit: { off: string | null; run: () => void };
  onDiscard: () => void;
}

/** Under a message of the owner's that is not known to be stored and is not being sent. */
export function UnsentFooter({ retry, edit, onDiscard }: UnsentControls) {
  const action = (label: string, off: string | null, run: () => void) => (
    <Tooltip label={off ?? ''} side="top" disabled={off === null}>
      <Button variant="ghost" size="sm" className="h-6 px-1.5 aria-disabled:opacity-45" aria-disabled={off !== null || undefined} onClick={() => off === null && run()}>
        {label}
      </Button>
    </Tooltip>
  );
  return (
    <div role="group" aria-label="Message not sent" className="flex h-6 items-center gap-0.5 text-[11px]">
      <span className="mr-1 text-[var(--danger)]">Not sent</span>
      {retry && action('Retry', retry.off, retry.run)}
      {action('Edit', edit.off, edit.run)}
      {action('Discard', null, onDiscard)}
    </div>
  );
}

function AuthorLine({ icon, name, model }: { icon: ReactNode; name: string; model: string | null }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-[13px]">
      {icon}
      <span className="shrink-0 font-semibold text-[var(--ink)]">{name}</span>
      {model !== null && <span className="truncate font-mono text-[11px] text-[var(--ink-3)]">{model}</span>}
    </div>
  );
}

/** Above a stored reply: who wrote it, and (when there is one) what the turn used. */
export function ReplyHeader({
  message: m,
  project,
  canInspect,
  onInspect,
  onFold,
}: {
  message: StudioMessage;
  project: Project;
  /** The receipt's session exists and can open in the panel. */
  canInspect: (sessionId: string) => boolean;
  onInspect: (sessionId: string) => void;
  /** Called right before the receipt opens or closes. */
  onFold: () => void;
}) {
  const actor = formatActor(m.authorId);
  const family = familyOfProvider(m.provider) ?? actorFamily(actor, project.settings.roles);
  const receipt = readReceipt(m.meta);
  return (
    <div className="space-y-2">
      <AuthorLine
        icon={<ActorIcon actor={actor} family={family} className="size-4" />}
        name={actor.kind === 'other' ? m.authorName : actor.label}
        model={m.model}
      />
      {receipt && <ReceiptFold receipt={receipt} onInspect={canInspect(receipt.sessionId) ? onInspect : null} onFold={onFold} />}
    </div>
  );
}

/** Under a stored message: the plan tab its turn filled, and when it was written. */
export function StoredFooter({ message: m, onOpenPlan }: { message: StudioMessage; /** Absent where there is no plan to open. */ onOpenPlan?: (tab: RailUpdateMeta['tab']) => void }) {
  const railUpdate = m.authorKind === 'human' ? null : readRailUpdate(m.meta);
  return (
    <div className="space-y-1">
      {railUpdate && onOpenPlan && <RailUpdateChip update={railUpdate} onOpen={() => onOpenPlan(railUpdate.tab)} />}
      <MessageMeta message={m} />
    </div>
  );
}

/** "Worked for 32s": opens to what the turn used. */
function ReceiptFold({ receipt, onInspect, onFold }: { receipt: TurnReceipt; onInspect: ((sessionId: string) => void) | null; onFold: () => void }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          onFold();
          setOpen((v) => !v);
        }}
        className={cn(foldRow, 'transition-colors hover:text-[var(--ink-2)]', focusRing)}
      >
        Worked for {formatDuration(receipt.durationMs)}
        <Chevron aria-hidden className="size-3.5" />
      </button>
      {open && <ReceiptDetails receipt={receipt} onInspect={onInspect} />}
    </div>
  );
}

function ReceiptDetails({ receipt: r, onInspect }: { receipt: TurnReceipt; onInspect: ((sessionId: string) => void) | null }) {
  const tools = receiptTools(r);
  const tokens = receiptTokens(r);
  return (
    <dl className="grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-b border-[var(--line)] py-3 text-[12px] leading-5 [&>dd]:min-w-0 [&>dd]:text-[var(--ink-2)] [&>dt]:text-[var(--ink-3)]">
      {tools.length > 0 && (
        <>
          <dt>Tools</dt>
          <dd>
            <ul>
              {tools.map((t) => (
                <li key={t.name} className="flex items-baseline gap-2">
                  <span className="truncate font-mono text-[11px]">{t.name}</span>
                  {t.calls !== null && <span className="shrink-0 font-mono text-[11px] text-[var(--ink-3)] tabular-nums">×{t.calls}</span>}
                </li>
              ))}
            </ul>
          </dd>
        </>
      )}
      <dt>Tokens</dt>
      <dd className="font-mono text-[11px] tabular-nums leading-5">
        {formatTokens(tokens.totalIn)} in{tokens.cachedPct > 0 && ` (${tokens.cachedPct}% cached)`} · {formatTokens(tokens.out)} out
      </dd>
      {r.costUsd > 0 && (
        <>
          <dt>Cost</dt>
          <dd className="font-mono text-[11px] tabular-nums leading-5">{formatCost(r.costUsd)}</dd>
        </>
      )}
      <dt>Control</dt>
      <dd>{r.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}</dd>
      {r.note && (
        <>
          <dt>Context</dt>
          <dd>{r.note}</dd>
        </>
      )}
      <dt>Session</dt>
      <dd className="flex items-center gap-2">
        <span className="truncate font-mono text-[11px] text-[var(--ink-3)]">{r.sessionId}</span>
        {onInspect && (
          <button
            type="button"
            onClick={() => onInspect(r.sessionId)}
            className={cn('inline-flex shrink-0 items-center gap-1 rounded font-medium text-[var(--ink)] hover:underline', focusRing)}
          >
            Inspect
            <ArrowRight className="size-3" />
          </button>
        )}
      </dd>
    </dl>
  );
}

/** A structured phase call filled Scope or Spec; this chip opens that tab in the side panel. */
function RailUpdateChip({ update, onOpen }: { update: RailUpdateMeta; onOpen: () => void }) {
  const where = update.tab === 'scope' ? 'Scope' : 'Spec';
  return (
    <button
      type="button"
      onClick={onOpen}
      title={`Open ${where} in the panel`}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--line)] bg-[var(--surface)] px-2 py-1 text-[12px] text-[var(--ink-2)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
        focusRing,
      )}
    >
      <ArrowUpRight className="size-3 shrink-0 text-[var(--ink-3)]" aria-hidden />
      <span className="truncate">
        <span className="font-medium text-[var(--ink)]">{update.label}</span>
        {update.detail && <span className="text-[var(--ink-3)]"> · {update.detail}</span>}
      </span>
    </button>
  );
}

/** What a structured call is doing, by the author it runs as. */
const STRUCTURED_LABEL: Record<string, string> = {
  'agent:pm': 'PM drafting the Scope Brief…',
  'agent:architect': 'Architect drafting the Architecture…',
  'agent:second_opinion': 'Running the Second Opinion…',
};

/** Above a turn in flight: who is working, and for how long. Its tools and the reply as it is written are the message's own. */
export function LiveHeader({
  authorId,
  kind,
  startedAt,
  project,
  model,
}: {
  authorId: string;
  kind: 'chat' | 'structured';
  startedAt: string;
  project: Project;
  model: { family: ModelFamily; model: string } | null;
}) {
  const actor = formatActor(authorId);
  const family = model?.family ?? actorFamily(actor, project.settings.roles);
  const label = kind === 'structured' ? STRUCTURED_LABEL[authorId] : undefined;
  return (
    <div className="space-y-2">
      <AuthorLine icon={<ActorIcon actor={actor} family={family} className="size-4" />} name={actor.label} model={model?.model ?? null} />
      <div className={cn(foldRow, 'min-w-0 gap-2')}>
        <span role="status" className="sr-only">{`${actor.label} is working`}</span>
        <Working since={startedAt} className="shrink-0" />
      </div>
      {label !== undefined && <p className="text-[14px] leading-6 text-[var(--ink-3)]">{label}</p>}
    </div>
  );
}
