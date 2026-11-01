// The discussion mode on the composer's To: line (docs/DESIGN.md → Discussion header): how agents take turns after the
// owner's message. The labels are fixed (lib.ts MODE_LABEL / modeLabel); nothing is inferred from the conversation.
import { api } from '../api.ts';
import { attempt } from '../store.ts';
import type { Discussion, Mode } from '../types.ts';
import { MODE_DESC, modeLabel } from '../lib.ts';
import { Chip, Icon, Listbox, Popover, PopoverSection, Stepper, Switch, type ListOption } from '../ui/index.ts';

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
    <Popover kind="dialog" label="Replies" placement="top-start" width={340} panelClassName="mode-panel" trigger={({ triggerProps }) => (
      <Chip className="mode-chip" {...triggerProps} disabled={ended} data-tip={MODE_DESC[d.mode]} aria-label={`Replies: ${modeLabel(d.mode, limit)}`}>
        {/* The icon shows only when a narrow column folds the label away (the composer's container query). */}
        <span className="mode-icon"><Icon name="replies" size={14} /></span>
        <span className="mode-label">{modeLabel(d.mode, limit)}</span>
      </Chip>
    )}>
      {close => (<>
        <Listbox label="Replies" options={options} value={d.mode} activeSelected
          onChange={m => { if (m !== d.mode) setMode(m); if (m === 'manual') close(); }} />
        {d.mode !== 'manual' && (
          <PopoverSection label="Automatic replies">
            <div className="pop-field-row">
              <span>{d.mode === 'settle' ? 'Maximum automatic replies' : 'Automatic replies per message'}</span>
              <Stepper size="sm" label={d.mode === 'settle' ? 'Maximum automatic replies' : 'Automatic replies per message'} value={limit}
                min={d.mode === 'settle' ? 1 : 0} max={d.mode === 'settle' ? 100 : 50} onChange={setLimit} />
            </div>
            <Switch label="Ask before each automatic reply" checked={d.approveEach}
              onChange={e => void attempt(() => api.updateDiscussion(d.id, { approveEach: e.target.checked }))} />
          </PopoverSection>
        )}
      </>)}
    </Popover>
  );
}
