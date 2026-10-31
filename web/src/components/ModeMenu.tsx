// The discussion mode on the composer's To: line (docs/DESIGN.md → Discussion header): how agents take turns after the
// owner's message. The labels are fixed (lib.ts MODE_LABEL / modeLabel); nothing is inferred from the conversation.
import { api } from '../api.ts';
import { attempt } from '../store.ts';
import type { Discussion, Mode } from '../types.ts';
import { MODE_DESC, modeLabel } from '../lib.ts';
import { Chip, Listbox, Popover, PopoverSection, Stepper, Switch, type ListOption } from '../ui/index.ts';

/**
 * The discussion mode (a list with check marks) plus the chosen mode's turn limit and per-turn approval. It sits on the
 * composer's To: line, next to whom the message goes to.
 */
export function ModeMenu({ d }: { d: Discussion }) {
  const ended = d.status === 'ended';
  const setMode = (mode: Mode) => void attempt(() => api.updateDiscussion(d.id, { mode }));
  const limit = d.mode === 'settle' ? d.settleCeiling : d.autoLimit;
  const setLimit = (n: number) => void attempt(() => api.updateDiscussion(d.id, d.mode === 'settle' ? { settleCeiling: n } : { autoLimit: n }));
  const options: ListOption<Mode>[] = (['manual', 'auto', 'settle'] as Mode[]).map(m => ({ value: m, label: modeLabel(m, d.autoLimit), description: MODE_DESC[m] }));
  return (
    <Popover kind="dialog" label="Discussion mode" placement="top-start" width={340} panelClassName="mode-panel" trigger={({ triggerProps }) => (
      <Chip className="mode-chip" {...triggerProps} disabled={ended} data-tip={MODE_DESC[d.mode]}>
        {modeLabel(d.mode, limit)}
      </Chip>
    )}>
      {close => (<>
        <Listbox label="Discussion mode" options={options} value={d.mode} activeSelected
          onChange={m => { if (m !== d.mode) setMode(m); if (m === 'manual') close(); }} />
        {d.mode !== 'manual' && (
          <PopoverSection label="Automatic turn settings">
            <div className="pop-field-row">
              <span>{d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'}</span>
              <Stepper size="sm" label={d.mode === 'settle' ? 'Maximum automatic turns' : 'Automatic turns per message'} value={limit}
                min={d.mode === 'settle' ? 1 : 0} max={d.mode === 'settle' ? 100 : 50} onChange={setLimit} />
            </div>
            <Switch label="Ask before each automatic turn" checked={d.approveEach}
              onChange={e => void attempt(() => api.updateDiscussion(d.id, { approveEach: e.target.checked }))} />
          </PopoverSection>
        )}
      </>)}
    </Popover>
  );
}
