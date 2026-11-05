// The answer to a blocked roadmap item (docs/ORCHESTRATOR.md §2.2a; docs/DESIGN.md → Decision card), one form wherever it
// is asked: the CTO's question card (its conversation, a ticket, the Inbox, Plan's details) and Plan's resolution of a
// block that has no question (a cancelled ticket). The four resolutions, in the server's order, each saying what it needs
// and does; Clarify needs your text (the note); Relax needs the new acceptance criteria — an editable list prefilled with
// the item's current ones. Explicit fields only: the option's index picks the resolution.
import { useState } from 'react';
import { BLOCK_RESOLUTIONS, type BlockResolution } from '../types.ts';
import { BLOCK_NEEDS, BLOCK_OPTION_LABELS, TARGET_ROOM, cleanCriteria } from '../planBlocked.ts';
import { Button, Icon, IconButton } from '../ui/index.ts';
import type { DecisionChoice, DecisionFormProps } from './DecisionCard.tsx';

type Target = 'spec' | 'design' | 'tech';

/**
 * The form's parts for a block's four resolutions (spread into DecisionCard or DecisionForm), and the criteria to send.
 * `labels`: the options as asked (a question's own option texts), else the server's labels.
 */
export function useBlockAnswer(block: { acceptance: string[]; target?: Target | null }, labels?: readonly string[]) {
  const [criteria, setCriteria] = useState<string[]>(() => (block.acceptance.length ? block.acceptance : ['']));
  const room = block.target ? TARGET_ROOM[block.target] : 'the chat that owns its document';
  const resolution = (option: number | undefined): BlockResolution | undefined => (option !== undefined ? BLOCK_RESOLUTIONS[option] : undefined);
  const options: DecisionChoice[] = BLOCK_RESOLUTIONS.map((r, i) => ({ label: labels?.[i] ?? BLOCK_OPTION_LABELS[r], description: BLOCK_NEEDS[r](room) }));
  const form: Pick<DecisionFormProps, 'options' | 'requireOption' | 'needs' | 'notePlaceholder' | 'extra'> = {
    options,
    requireOption: true,
    needs: (option, note) => {
      const r = resolution(option);
      if (r === 'clarify' && !note) return 'Write your clarification below.';
      if (r === 'relax' && !cleanCriteria(criteria).length) return 'Keep at least one acceptance criterion.';
      return null;
    },
    notePlaceholder: option => (resolution(option) === 'clarify' ? 'Your clarification (required)' : undefined),
    extra: option => (resolution(option) === 'relax'
      ? <AcceptanceEditor value={criteria} onChange={setCriteria} original={block.acceptance} /> : null),
  };
  return { form, resolution, acceptance: (option: number | undefined) => (resolution(option) === 'relax' ? cleanCriteria(criteria) : undefined) };
}

/** The item's acceptance criteria as an editable list: edit, add and remove rows (Relax sends the whole list). */
export function AcceptanceEditor({ value, onChange, original }: { value: string[]; onChange: (v: string[]) => void; original: string[] }) {
  const changed = cleanCriteria(value).join('\u0000') !== cleanCriteria(original).join('\u0000');
  return (
    <fieldset className="acc-edit">
      <legend className="field-label">New acceptance criteria</legend>
      <ol className="acc-list">
        {value.map((c, i) => (
          <li key={i} className="acc-row">
            <span className="acc-n num" aria-hidden="true">{i + 1}.</span>
            <textarea className="control" rows={1} value={c} aria-label={`Criterion ${i + 1}`}
              onChange={e => onChange(value.map((x, j) => (j === i ? e.target.value : x)))} />
            <IconButton size="sm" icon="close" label={`Remove criterion ${i + 1}`} disabled={value.length === 1}
              onClick={() => onChange(value.filter((_, j) => j !== i))} />
          </li>
        ))}
      </ol>
      <div className="acc-tools">
        <Button size="sm" onClick={() => onChange([...value, ''])}><Icon name="plus" size={12} /> Add criterion</Button>
        {changed && <Button size="sm" onClick={() => onChange(original.length ? original : [''])}>Restore the current list</Button>}
        <span className="hint">The list replaces the item's criteria.</span>
      </div>
    </fieldset>
  );
}
