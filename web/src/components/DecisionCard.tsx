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

interface Props {
  /** The asker, for its role mark and name ("CTO"). */
  asker: { name: string; color?: string; icon?: RoleIcon | null };
  askedAt: string;
  /** A fact after the time ("blocks Checkout, Search"). */
  context?: ReactNode;
  question: string;
  options: DecisionChoice[];
  /** The option chosen to start with (a recommendation); none by default. */
  initial?: number | null;
  /** Set once answered: the card shows the answer instead of the form. */
  answered?: DecisionAnswered | null;
  /** Sends the answer (option index or none, and the note); resolves true when it was accepted. */
  onAnswer: (option: number | undefined, note: string) => Promise<boolean>;
  id?: string;
  className?: string;
}

export function DecisionCard({ asker, askedAt, context, question, options, initial = null, answered, onAnswer, id, className }: Props) {
  const [option, setOption] = useState<string>(initial !== null ? String(initial) : '');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  // An option, or (with no option chosen) the note on its own.
  const ready = option !== '' || !!note.trim();
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    const ok = await onAnswer(option === '' ? undefined : Number(option), note.trim());
    setBusy(false);
    if (ok) setNote('');
  };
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
      {answered ? (
        <p className="dc-answer"><Tag>Your answer</Tag>{' '}
          {answered.option !== null && <strong>{answered.option}</strong>}{answered.option !== null && answered.text ? ' — ' : ''}{answered.text}
          {answered.at && <span className="dc-meta"> · {timeLabel(answered.at)}</span>}</p>
      ) : (
        <form className="dc-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
          {options.length > 0 && (
            <RadioGroup label="Your answer" value={option} onChange={setOption}
              options={options.map((o, i) => ({
                value: String(i),
                label: <>{o.label}{o.recommended && <> <Tag tone="accent">Recommended</Tag></>}</>,
                description: o.description || undefined,
              }))} />
          )}
          <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)}
            placeholder={options.length ? 'Add a note (optional)' : 'Your answer'} aria-label={options.length ? `Note for ${asker.name}` : 'Your answer'} />
          <div className="dc-actions">
            <Button size="sm" type="submit" loading={busy} disabled={!ready}>Answer</Button>
          </div>
        </form>
      )}
    </Card>
  );
}
