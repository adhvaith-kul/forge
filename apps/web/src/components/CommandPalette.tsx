import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { CornerDownLeft, Search } from 'lucide-react';
import { Kbd, cn } from './ui/index.ts';

export interface PaletteCommand {
  /** Unique across the whole list. */
  id: string;
  /** Group heading; groups render in the order their first command appears. */
  group: string;
  label: string;
  /** Muted text after the label (status, kind, branch…); also searched. */
  detail?: string;
  icon?: ReactNode;
  shortcut?: string;
  /** Extra searchable words that are not displayed. */
  keywords?: string;
  run: () => void;
}

/**
 * Every whitespace-separated token of the query must appear (case-insensitive) somewhere in the
 * command's group, label, detail or keywords. An empty query matches everything.
 */
function matches(cmd: PaletteCommand, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = `${cmd.group} ${cmd.label} ${cmd.detail ?? ''} ${cmd.keywords ?? ''}`.toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

/** VS Code-style command palette on Base UI Dialog: ↑/↓ to move, Enter to run, Esc to close. */
export function CommandPalette({
  open,
  onOpenChange,
  commands,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: PaletteCommand[];
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  /** Set when a command ran: focus then stays where the command put it instead of returning to the trigger. */
  const ranRef = useRef(false);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActive(0);
      ranRef.current = false;
    }
  }, [open]);

  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = useMemo(() => commands.filter((c) => matches(c, tokens)), [commands, tokens.join(' ')]);

  // Group in first-appearance order, keeping a flat index for keyboard navigation.
  const groups = useMemo(() => {
    const out: Array<{ group: string; items: Array<{ cmd: PaletteCommand; index: number }> }> = [];
    filtered.forEach((cmd, index) => {
      let g = out.find((x) => x.group === cmd.group);
      if (!g) {
        g = { group: cmd.group, items: [] };
        out.push(g);
      }
      g.items.push({ cmd, index });
    });
    return out;
  }, [filtered]);

  // Display order differs from `filtered` order only when groups interleave; navigate in display order.
  const order = groups.flatMap((g) => g.items.map((i) => i.index));
  const activePos = Math.min(active, Math.max(0, order.length - 1));
  const activeIndex = order[activePos];

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  function execute(cmd: PaletteCommand | undefined) {
    if (!cmd) return;
    ranRef.current = true;
    onOpenChange(false);
    cmd.run();
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (order.length === 0 ? 0 : (Math.min(a, order.length - 1) + 1) % order.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (order.length === 0 ? 0 : (Math.min(a, order.length - 1) - 1 + order.length) % order.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      execute(activeIndex === undefined ? undefined : filtered[activeIndex]);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/40 transition-opacity duration-100 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <Dialog.Popup
          initialFocus={inputRef}
          finalFocus={() => !ranRef.current}
          className={cn(
            'fixed left-1/2 top-[10vh] z-50 flex max-h-[min(520px,76vh)] w-[min(620px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-[var(--line-strong)] bg-[var(--surface-elevated)] text-[var(--ink)] shadow-[0_24px_64px_-12px_rgba(0,0,0,0.5)] outline-none',
            'transition-[opacity,scale] duration-100 ease-out data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0',
          )}
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-[var(--line)] px-3.5">
            <Search aria-hidden className="size-4 shrink-0 text-[var(--ink-3)]" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              placeholder="Search or jump to…"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={activeIndex === undefined ? undefined : `${listId}-${activeIndex}`}
              aria-autocomplete="list"
              spellCheck={false}
              className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-[var(--ink)] outline-none placeholder:text-[var(--ink-3)]"
            />
            <Kbd>Esc</Kbd>
          </div>

          <div ref={listRef} id={listId} role="listbox" aria-label="Commands" className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {order.length === 0 ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--ink-3)]">No results for “{query.trim()}”</div>
            ) : (
              groups.map((g) => (
                <div key={g.group} role="group" aria-label={g.group} className="mb-1 last:mb-0">
                  <div className="flex h-7 items-center px-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">
                    {g.group}
                  </div>
                  {g.items.map(({ cmd, index }) => {
                    const isActive = index === activeIndex;
                    return (
                      <div
                        key={cmd.id}
                        id={`${listId}-${index}`}
                        role="option"
                        aria-selected={isActive}
                        data-active={isActive ? 'true' : undefined}
                        onMouseMove={() => {
                          const pos = order.indexOf(index);
                          if (pos !== activePos) setActive(pos);
                        }}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => execute(cmd)}
                        className={cn(
                          'flex h-8 cursor-default select-none items-center gap-2.5 rounded-md px-2.5 text-[13px] [&_svg]:size-4 [&_svg]:shrink-0',
                          isActive ? 'bg-[var(--sel-bg)] text-[var(--ink)]' : 'text-[var(--ink-2)]',
                        )}
                      >
                        <span className={cn('flex', isActive ? 'text-[var(--ink)]' : 'text-[var(--ink-3)]')}>{cmd.icon}</span>
                        <span className="min-w-0 truncate">{cmd.label}</span>
                        {cmd.detail && <span className="min-w-0 shrink truncate text-xs text-[var(--ink-3)]">{cmd.detail}</span>}
                        <span className="ml-auto flex shrink-0 items-center gap-1.5">
                          {cmd.shortcut && <Kbd>{cmd.shortcut}</Kbd>}
                          {isActive && <CornerDownLeft aria-hidden className="!size-3.5 text-[var(--ink-3)]" />}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className="flex h-8 shrink-0 items-center gap-3 border-t border-[var(--line)] px-3.5 text-[11px] text-[var(--ink-3)]">
            <span className="inline-flex items-center gap-1">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd>
              navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>↵</Kbd>
              open
            </span>
            <span className="ml-auto font-mono">{plural(order.length)}</span>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function plural(n: number): string {
  return `${n} ${n === 1 ? 'result' : 'results'}`;
}
