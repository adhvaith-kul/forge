import { Chip } from '../ui/index.ts';
import { STARTERS, starterLabel, type Starter, type StarterStage } from '../starters.ts';

/**
 * A row of starter prompts for an empty chat (ChatGPT's suggestions): a complete prompt is sent on click (`onSend`); a
 * template with a blank fills the message box (`onFill`). Which one is the starter's own field (starters.ts).
 */
export function StarterChips({ stage, onSend, onFill }: { stage: StarterStage; onSend: (text: string) => void; onFill: (text: string) => void }) {
  const pick = (s: Starter) => (s.on === 'send' ? onSend(s.text) : onFill(s.text));
  return (
    <div className="starters" role="group" aria-label="Suggested prompts">
      <span className="starters-label">Get started</span>
      {STARTERS[stage].map(s => (
        <Chip key={s.text} className="starter" onClick={() => pick(s)} data-tip={s.on === 'send' ? 'Send this message' : 'Add to the message box to finish'}>{starterLabel(s)}</Chip>
      ))}
    </div>
  );
}
