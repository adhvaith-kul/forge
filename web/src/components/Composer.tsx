import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Discussion, Message, Participant } from '../types.ts';
import { defaultTargets, ownerRecipients, isCommand } from '../lib.ts';
import { attempt, sendMessage } from '../store.ts';
import { api } from '../api.ts';
import { Avatar, Icon, Popover } from './ui.tsx';

interface Props {
  people: Participant[];
  discussion: Discussion;
  defaultRoute: string;
  replyTo: Message | null;
  onClearReply: () => void;
  editing: Message | null;
  onClearEdit: () => void;
  onSent: () => void;
}

interface Suggest { start: number; query: string; index: number }

export function Composer({ people, discussion, defaultRoute, replyTo, onClearReply, editing, onClearEdit, onSent }: Props) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[] | null>(null);  // manual recipient override
  const [picker, setPicker] = useState(false);
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const draftKey = `fo.draft.${discussion.id}`;

  // Restore / persist drafts per discussion.
  useEffect(() => {
    try { setText(localStorage.getItem(draftKey) ?? ''); } catch { setText(''); }
    setPicked(null);
  }, [draftKey]);
  useEffect(() => { try { if (!editing) localStorage.setItem(draftKey, text); } catch { /* ignore */ } }, [text, draftKey, editing]);
  useEffect(() => { if (editing) { setText(editing.text); ta.current?.focus(); } }, [editing]);
  useEffect(() => { if (replyTo) ta.current?.focus(); }, [replyTo]);

  // Autosize
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
  }, [text]);

  const mentioned = useMemo(() => ownerRecipients(text, people), [text, people]);
  const command = isCommand(text);
  const fallback = defaultTargets(defaultRoute, discussion.lastAddressedId, people);
  const recipients = mentioned.length ? mentioned : (picked ?? fallback);
  const byId = new Map(people.map(p => [p.id, p]));

  const options = useMemo(() => {
    if (!suggest) return [];
    const q = suggest.query.toLowerCase();
    const list = [
      ...people.map(p => ({ handle: p.handle, label: p.name, sub: p.roleTitle, p })),
      ...(people.length > 1 ? [{ handle: 'all', label: 'Everyone', sub: 'all participants', p: undefined }] : []),
    ];
    return list.filter(o => o.handle.toLowerCase().startsWith(q) || o.label.toLowerCase().startsWith(q));
  }, [suggest, people]);

  const updateSuggest = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const m = /(^|[\s(])@([A-Za-z0-9_-]*)$/.exec(before);
    if (m) setSuggest(s => ({ start: caret - m[2].length - 1, query: m[2], index: s?.query === m[2] ? s.index : 0 }));
    else setSuggest(null);
  };

  const choose = (handle: string) => {
    if (!suggest) return;
    const caret = ta.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, suggest.start)}@${handle} ${text.slice(caret)}`;
    setText(next);
    setSuggest(null);
    const pos = suggest.start + handle.length + 2;
    requestAnimationFrame(() => { ta.current?.focus(); ta.current?.setSelectionRange(pos, pos); });
  };

  const submit = async () => {
    const value = text.trim();
    if (!value) return;
    if (editing) {
      const ok = await attempt(() => api.edit(editing.id, value, crypto.randomUUID()));
      if (ok !== undefined) { setText(''); onClearEdit(); onSent(); }
      return;
    }
    const targets = !mentioned.length && !command && picked ? picked : undefined;
    setText('');
    setPicked(null);
    setSuggest(null);
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    const reply = replyTo?.id ?? null;
    onClearReply();
    onSent();
    await sendMessage(value, { targets, replyToId: reply });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest && options.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSuggest({ ...suggest, index: (suggest.index + 1) % options.length }); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSuggest({ ...suggest, index: (suggest.index - 1 + options.length) % options.length }); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(options[Math.min(suggest.index, options.length - 1)].handle); return; }
      if (e.key === 'Escape') { e.preventDefault(); setSuggest(null); return; }
    }
    if (e.key === 'Escape') { if (editing) { onClearEdit(); setText(''); } else if (replyTo) onClearReply(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
  };

  const wrapping = discussion.status === 'wrapping';
  const recipientNames = recipients.map(id => byId.get(id)?.name).filter(Boolean) as string[];
  const placeholder = wrapping ? 'Wrapping up… your message will be delivered after the synthesis'
    : recipientNames.length ? `Message ${joinNames(recipientNames)}…` : 'Write a message…';

  return (
    <div className="composer">
      {editing && (
        <div className="composer-bar">
          <Icon name="edit" size={14} /><span>Editing message #{editing.seq}. Sending will replace it and stop its replies.</span>
          <button type="button" className="icon-btn subtle" onClick={() => { onClearEdit(); setText(''); }} aria-label="Cancel edit"><Icon name="close" size={14} /></button>
        </div>
      )}
      {replyTo && !editing && (
        <div className="composer-bar">
          <Icon name="reply" size={14} />
          <span className="clip">Replying to <strong>{replyTo.authorKind === 'owner' ? 'yourself' : byId.get(replyTo.participantId ?? '')?.name ?? 'message'}</strong>: {replyTo.text.slice(0, 120)}</span>
          <button type="button" className="icon-btn subtle" onClick={onClearReply} aria-label="Cancel reply"><Icon name="close" size={14} /></button>
        </div>
      )}
      <div className="composer-row">
        <div className="recipients">
          {command ? (
            <span className="to-chip command">Command: {command === 'wrap' ? 'wrap up' : 'stop everything'}</span>
          ) : (
            <button type="button" className={`to-chip${mentioned.length ? ' fixed' : ''}`} disabled={!!mentioned.length || editing != null}
              onClick={() => setPicker(v => !v)} aria-haspopup="true" aria-expanded={picker}
              title={mentioned.length ? 'Recipients come from your @mentions' : 'Choose who receives this message'}>
              <span className="to-label">To</span>
              {recipients.map(id => byId.get(id)).filter(Boolean).map(p => (
                <span key={p!.id} className="to-name"><Avatar name={p!.name} color={p!.color} size={16} />{p!.name}</span>
              ))}
              {!mentioned.length && <Icon name="chevron" size={12} />}
            </button>
          )}
          <span className="spacer" />
          <Popover align="right" up trigger={({ open, toggle }) => (
            <button type="button" className="icon-btn subtle help-btn" onClick={toggle} aria-expanded={open} aria-label="Keyboard shortcuts and commands" title="Shortcuts">
              <Icon name="help" size={15} />
            </button>
          )}>
            {() => (
              <dl className="shortcuts">
                <dt><kbd>Enter</kbd></dt><dd>Send</dd>
                <dt><kbd>Shift</kbd>+<kbd>Enter</kbd></dt><dd>New line</dd>
                <dt><kbd>@</kbd></dt><dd>Address a participant; a message that starts with @names goes only to them</dd>
                <dt><code>/wrap</code></dt><dd>Stop the debate and write a synthesis</dd>
                <dt><code>/stop</code></dt><dd>Stop everything that is running or queued</dd>
                <dt><kbd>Esc</kbd></dt><dd>Cancel a reply or edit</dd>
              </dl>
            )}
          </Popover>
          {picker && !mentioned.length && (
            <div className="picker" role="menu">
              {people.map(p => {
                const on = recipients.includes(p.id);
                return (
                  <label key={p.id} className="picker-item">
                    <input type="checkbox" checked={on} onChange={() => {
                      const next = on ? recipients.filter(x => x !== p.id) : [...recipients, p.id];
                      setPicked(next.length ? next : recipients);
                    }} />
                    <Avatar name={p.name} color={p.color} size={18} /> {p.name} <span className="muted">@{p.handle}</span>
                  </label>
                );
              })}
              <div className="picker-foot">
                <button type="button" className="link-btn small" onClick={() => { setPicked(null); setPicker(false); }}>Reset to default</button>
                <button type="button" className="link-btn small" onClick={() => setPicker(false)}>Done</button>
              </div>
            </div>
          )}
        </div>
        <div className="input-wrap">
          {suggest && options.length > 0 && (
            <ul className="suggest" role="listbox" aria-label="Mention suggestions">
              {options.map((o, i) => (
                <li key={o.handle} role="option" aria-selected={i === suggest.index} className={i === suggest.index ? 'on' : ''}
                  onMouseDown={e => { e.preventDefault(); choose(o.handle); }}>
                  {o.p ? <Avatar name={o.p.name} color={o.p.color} size={20} /> : <span className="avatar all" aria-hidden="true">@</span>}
                  <strong>@{o.handle}</strong><span className="muted">{o.sub}</span>
                </li>
              ))}
            </ul>
          )}
          <textarea ref={ta} value={text} rows={1} aria-label="Message"
            placeholder={placeholder}
            onChange={e => { setText(e.target.value); updateSuggest(e.target.value, e.target.selectionStart); }}
            onKeyDown={onKey}
            onClick={e => updateSuggest(text, (e.target as HTMLTextAreaElement).selectionStart)}
            onBlur={() => setTimeout(() => setSuggest(null), 120)} />
          <button type="button" className="send-btn" onClick={() => void submit()} disabled={!text.trim()} aria-label={editing ? 'Save and resend' : 'Send'}>
            <Icon name="send" size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}

function joinNames(names: string[]) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
