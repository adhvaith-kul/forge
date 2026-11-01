// The decision card (docs/DESIGN.md → Decision card): one look for every question an agent puts to the owner — the CTO's
// questions (in its conversation, a ticket and the Inbox) and, as they adopt it, the agents' decision requests. A Card
// in the conversation's column: who asks · when · what it blocks; the question (Markdown); the options as radios with
// 3:1 rings (ui.css → --control-border); a note; one secondary Answer button (one strong button per page: the stage's
// own action keeps that role). Answered, it shows the answer in place. Explicit fields only.
import { useState, type ReactNode } from 'react';
import { Button, Card, RadioGroup, RoleMark, Tag, cx } from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { timeLabel } from '../lib.ts';
import type { RoleIcon } from '../roleIcons.ts';

export interface DecisionChoice { label: ReactNode; description?: string; recommended?: boolean }
export interface DecisionAnswered { option: ReactNode | null; text: string | null; at: string | null }

/** The answer form, on its own: the options as radios, what the chosen option adds, a note and one secondary button. */
export interface DecisionFormProps {
  options: DecisionChoice[];
  /** The option chosen to start with (a recommendation); none by default. */
  initial?: number | null;
  /** Sends the answer (option index or none, and the note); resolves true when it was accepted. */
  onAnswer: (option: number | undefined, note: string) => Promise<boolean>;
  /** An option is required (a decision request; a blocking question): the note alone does not answer. */
  requireOption?: boolean;
  /** What the chosen option still needs, as a sentence (e.g. Clarify needs your text); Answer stays disabled while set. */
  needs?: (option: number | undefined, note: string) => string | null;
  /** The note's placeholder for the chosen option (e.g. "Your clarification (required)"). */
  notePlaceholder?: (option: number | undefined) => string | undefined;
  /** Fields the chosen option adds under the options (e.g. Relax: the editable acceptance criteria). */
  extra?: (option: number | undefined) => ReactNode;
  /** A quiet secondary action beside Answer (e.g. Dismiss). */
  secondary?: ReactNode;
  /** The answer button's label (default "Answer"). */
  answerLabel?: string;
  /** The radios' group label (default "Your answer"). */
  legend?: string;
  /** Who the note is for, in its accessible name ("Note for CTO"). */
  noteFor?: string;
}

interface Props extends DecisionFormProps {
  /** The asker, for its role mark and name ("CTO"). */
  asker: { name: string; color?: string; icon?: RoleIcon | null };
  askedAt: string;
  /** A fact after the time ("blocks Checkout, Search"). */
  context?: ReactNode;
  question: string;
  /** Set once answered: the card shows the answer instead of the form. */
  answered?: DecisionAnswered | null;
  /** Something to read before answering, under the question (e.g. a proposed run configuration). */
  attachment?: ReactNode;
  id?: string;
  className?: string;
}

export function DecisionCard({ asker, askedAt, context, question, answered, id, className, attachment, ...form }: Props) {
  return (
    <Card as="article" className={cx('decision-card', answered ? 'is-answered' : 'is-open', className)} label={`${asker.name} asks`}
      header={(
        <header className="dc-head" id={id}>
          <RoleMark p={asker} />
          <span className="dc-who">{asker.name} asks</span>
          <span className="dc-meta">{timeLabel(askedAt)}</span>
          {context && <span className="dc-meta">{context}</span>}
        </header>
      )}>
      <div className="dc-question"><Markdown text={question} /></div>
      {attachment && !answered && <div className="dc-attachment">{attachment}</div>}
      {answered ? (
        <p className="dc-answer"><Tag>Your answer</Tag>{' '}
          {answered.option !== null && <strong>{answered.option}</strong>}{answered.option !== null && answered.text ? ' — ' : ''}{answered.text}
          {answered.at && <span className="dc-meta"> · {timeLabel(answered.at)}</span>}</p>
      ) : <DecisionForm noteFor={asker.name} {...form} />}
    </Card>
  );
}

/** The decision card's form without the card (e.g. Plan's resolution of a block that has no question). */
export function DecisionForm({ options, initial = null, onAnswer, requireOption, needs, notePlaceholder, extra, secondary,
  answerLabel = 'Answer', legend = 'Your answer', noteFor }: DecisionFormProps) {
  const [option, setOption] = useState<string>(initial !== null ? String(initial) : '');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = option === '' ? undefined : Number(option);
  const missing = needs?.(chosen, note.trim()) ?? null;
  // An option, or (with no option chosen, where allowed) the note on its own; and whatever the option needs.
  const ready = (option !== '' || (!requireOption && !!note.trim())) && !missing;
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const ok = await onAnswer(option === '' ? undefined : Number(option), note.trim());
    setBusy(false);
    if (ok) setNote('');
  };
  return (
    <form className="dc-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
      {options.length > 0 && (
        <RadioGroup label={legend} value={option} onChange={setOption}
          options={options.map((o, i) => ({
            value: String(i),
            label: <>{o.label}{o.recommended && <> <Tag tone="accent">Recommended</Tag></>}</>,
            description: o.description || undefined,
          }))} />
      )}
      {extra?.(chosen)}
      <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)}
        placeholder={notePlaceholder?.(chosen) ?? (options.length ? 'Add a note (optional)' : 'Your answer')}
        aria-label={options.length ? (noteFor ? `Note for ${noteFor}` : 'Note') : 'Your answer'} />
      <div className="dc-actions">
        {missing && option !== '' && <span className="hint dc-needs">{missing}</span>}
        {secondary}
        <Button size="sm" type="submit" loading={busy} disabled={!ready}>{answerLabel}</Button>
      </div>
    </form>
  );
}
