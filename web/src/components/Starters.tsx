import { Chip } from '../ui/index.ts';
import { STARTERS, type StarterStage } from '../starters.ts';

/** A row of starter prompts for an empty chat; picking one fills the composer (never sends). */
export function StarterChips({ stage, onPick }: { stage: StarterStage; onPick: (text: string) => void }) {
  return (
    <div className="starters" role="group" aria-label="Suggested prompts">
      <span className="starters-label">Get started</span>
      {STARTERS[stage].map(t => (
        <Chip key={t} className="starter" onClick={() => onPick(t)} data-tip="Add to the message box">{t.endsWith(' ') ? `${t.trim()} …` : t}</Chip>
      ))}
    </div>
  );
}
