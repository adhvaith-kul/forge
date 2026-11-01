import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Discussion, Message, Participant } from '../types.ts';
import { CTO_PARTICIPANT_ID, CTO_PERSON, defaultTargets, ownerRecipients, isCommand, withCto } from '../lib.ts';
import { attempt, openSettings, openWork, sendMessage, setState, useStore } from '../store.ts';
import { api } from '../api.ts';
import { RoleMark, ParticipantDot, Button, ComboboxPopup, Icon, IconButton, MultiSelect, Popover, listKey, type ListOption, LinkButton, Chip } from '../ui/index.ts';
import { SHORTCUTS, is, keysOf } from '../shortcuts.ts';
import { ShortcutRow } from './Settings.tsx';
import { ModeMenu } from './ModeMenu.tsx';

interface Props {
  people: Participant[];
  /** The other rooms' participants this room can @mention as guests (explicit mention only; never default recipients). */
  guests?: Participant[];
  /** Guest id → the room they belong to (shown in the suggestions). */
  guestRoom?: Map<string, string>;
  /** New topic (rooms): files the current chapter and starts the next. */
  onNewTopic?: () => void;
  /** A bar above the message box (the closed chapter waiting for the owner). */
  top?: ReactNode;
  discussion: Discussion;
  defaultRoute: string;
  replyTo: Message | null;
  onClearReply: () => void;
  editing: Message | null;
  onClearEdit: () => void;
  onSent: () => void;
}

interface Suggest { start: number; query: string; index: number }

export function Composer({ people, guests = [], guestRoom, onNewTopic, top, discussion, defaultRoute, replyTo, onClearReply, editing, onClearEdit, onSent }: Props) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[] | null>(null);  // manual recipient override
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  /** A message the server refused before storing it (e.g. @CTO while Work mode is off), shown here with the text restored. */
  const [refused, setRefused] = useState<string | null>(null);
  const workMode = useStore(s => s.projects.find(p => p.id === s.activeProjectId)?.workMode === true);
  const addressable = useMemo(() => withCto(people), [people]);
  // Guests are reachable by @mention only; members (and @all) stay within the room.
  const guestsFree = useMemo(() => guests.filter(g => !addressable.some(p => p.handle.toLowerCase() === g.handle.toLowerCase())), [guests, addressable]);
  const ta = useRef<HTMLTextAreaElement>(null);
  const inputWrap = useRef<HTMLDivElement>(null);
  const mentionId = useId();
  const draftKey = `fo.draft.${discussion.id}`;

  // Restore / persist drafts per discussion.
  useEffect(() => {
    try { setText(localStorage.getItem(draftKey) ?? ''); } catch { setText(''); }
    setPicked(null);
  }, [draftKey]);
  useEffect(() => { try { if (!editing) localStorage.setItem(draftKey, text); } catch { /* ignore */ } }, [text, draftKey, editing]);
  useEffect(() => { if (editing) { setText(editing.text); ta.current?.focus(); } }, [editing]);
  useEffect(() => { if (replyTo) ta.current?.focus(); }, [replyTo]);
  // A starter chip filled the composer: take the text once, then put the caret at its end.
  const prefill = useStore(s => s.composerPrefill);
  useEffect(() => {
    if (!prefill) return;
    setText(prefill.text);
    setState({ composerPrefill: null });
    requestAnimationFrame(() => { const el = ta.current; if (el) { el.focus(); el.setSelectionRange(prefill.text.length, prefill.text.length); } });
  }, [prefill]);

  // Autosize
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`; // CSS clamps it between --composer-min and --composer-max
  }, [text]);

  // @all means the members; the CTO (like a guest) is reached only by its own handle.
  const ctoOnly = useMemo(() => addressable.filter(p => !people.includes(p)), [addressable, people]);
  const mentioned = useMemo(() => ownerRecipients(text, people, [...guestsFree, ...ctoOnly]), [text, people, guestsFree, ctoOnly]);
  const command = isCommand(text);
  const fallback = defaultTargets(defaultRoute, discussion.lastAddressedId, people);
  const recipients = mentioned.length ? mentioned : (picked ?? fallback);
  const byId = new Map([...guestsFree, ...addressable].map(p => [p.id, p]));

  const options = useMemo<ListOption[]>(() => {
    if (!suggest) return [];
    const q = suggest.query.toLowerCase();
    const list: ListOption[] = [
      ...people.map(p => ({ value: p.handle, label: `@${p.handle}`, text: p.handle, secondary: p.roleTitle || p.name,
        leading: <RoleMark p={p} /> })),
      ...(people.length > 1 ? [{ value: 'all', label: '@all', text: 'all', secondary: 'All agents in this chat',
        leading: <span className="role-mark role-mark-all" aria-hidden="true">@</span> }] : []),
      ...guestsFree.map(p => ({ value: p.handle, label: `@${p.handle}`, text: p.handle, secondary: `${p.roleTitle || p.name} · ${guestRoom?.get(p.id) ? `from the ${guestRoom.get(p.id)} chat` : 'from another chat'}`,
        leading: <RoleMark p={p} /> })),
      ...(addressable.length > people.length ? [{ value: 'CTO', label: '@CTO', text: 'CTO',
        secondary: workMode ? 'Chief Technology Officer · answers in this chat' : 'Chief Technology Officer · available when Work mode is on',
        leading: <RoleMark p={CTO_PERSON} /> }] : []),
    ];
    // Exact prefix match on the handle or the participant's name.
    return list.filter(o => o.value.toLowerCase().startsWith(q)
      || [...people, ...guestsFree].find(p => p.handle === o.value)?.name.toLowerCase().startsWith(q) || (o.value === 'all' && 'everyone'.startsWith(q)));
  }, [suggest, people, addressable, guestsFree, guestRoom, workMode]);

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
    setRefused(null);
    const asksCto = mentioned.includes(CTO_PARTICIPANT_ID);
    const res = await sendMessage(value, { targets, replyToId: reply, inlineErrors: asksCto });
    if (res?.error) { setText(value); setRefused(res.error); requestAnimationFrame(() => ta.current?.focus()); }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggest && options.length) {
      const setActive = (i: number) => setSuggest({ ...suggest, index: i });
      if (is('composer.acceptMention', e)) { e.preventDefault(); choose(options[Math.max(0, suggest.index)].value); return; }
      if (is('composer.cancel', e)) { e.preventDefault(); e.stopPropagation(); setSuggest(null); return; }
      if (e.key !== ' ' && e.key !== 'Home' && e.key !== 'End' && listKey(e, options, suggest.index, setActive, i => choose(options[i].value))) return;
    }
    if (is('composer.cancel', e)) { if (editing) { onClearEdit(); setText(''); } else if (replyTo) onClearReply(); return; }
    if (is('composer.send', { ...e, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void submit(); }
  };

  const recipientOptions: ListOption[] = [
    ...(people.length > 1 ? [{ value: '__all', label: 'All agents', leading: <span className="role-mark role-mark-all" aria-hidden="true">@</span> }] : []),
    ...people.map(p => ({ value: p.id, label: p.name, secondary: `@${p.handle}`, leading: <RoleMark p={p} /> })),
  ];
  const everyone = people.length > 1 && people.every(p => recipients.includes(p.id));
  const toggleRecipient = (v: string) => {
    if (v === '__all') { setPicked(everyone ? fallback : people.map(p => p.id)); return; }
    const next = recipients.includes(v) ? recipients.filter(x => x !== v) : [...recipients, v];
    setPicked(next.length ? people.map(p => p.id).filter(id => next.includes(id)) : recipients);
  };

  const wrapping = discussion.status === 'wrapping';
  const recipientNames = recipients.map(id => byId.get(id)?.name).filter(Boolean) as string[];
  const placeholder = wrapping ? 'Writing the wrap-up. Your message is sent when it finishes.'
    : recipientNames.length ? `Message ${joinNames(recipientNames)}…` : 'Write a message…';

  return (
    <div className="composer">
      {top}
      {editing && (
        <div className="composer-bar">
          <Icon name="edit" size={14} /><span>Editing your message. Sending replaces it and stops its replies.</span>
          <IconButton label="Cancel edit" icon="close" size="sm" onClick={() => { onClearEdit(); setText(''); }} />
        </div>
      )}
      {refused && (
        <div className="composer-bar is-error" role="alert">
          <Icon name="close" size={14} /><span className="clip">Not sent: {refused}</span>
          {!workMode && <LinkButton size="sm" onClick={() => openWork()}>Open Build</LinkButton>}
          <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setRefused(null)} />
        </div>
      )}
      {replyTo && !editing && (
        <div className="composer-bar">
          <Icon name="reply" size={14} />
          <span className="clip">Replying to <strong>{replyTo.authorKind === 'owner' ? 'yourself' : byId.get(replyTo.participantId ?? '')?.name ?? 'message'}</strong>: {replyTo.text.slice(0, 120)}</span>
          <IconButton label="Cancel reply" icon="close" size="sm" onClick={onClearReply} />
        </div>
      )}
      {/* The message box (Claude Code's, docs/DESIGN.md → Message box): one line that grows with the text, Send inside on
          the right. Under it, a row aligned to the box's edges: who it goes to and how replies work on the left, New topic
          and help on the right. The row folds as the column narrows (help, then the mode's label, then the names become a
          count) and wraps rather than overflow. */}
      <div className="composer-box">
        <div className="input-wrap" ref={inputWrap}>
          <ComboboxPopup id={mentionId} label="Mention suggestions" anchor={() => inputWrap.current} open={!!suggest} options={options}
            active={suggest?.index ?? -1} onHover={i => suggest && setSuggest({ ...suggest, index: i })} onPick={i => choose(options[i].value)} />
          <textarea ref={ta} value={text} rows={1} aria-label="Message"
            placeholder={placeholder}
            aria-autocomplete="list" aria-expanded={!!suggest && options.length > 0}
            aria-controls={suggest && options.length ? mentionId : undefined}
            aria-activedescendant={suggest && options.length && suggest.index >= 0 ? `${mentionId}-o${suggest.index}` : undefined}
            onChange={e => { setText(e.target.value); updateSuggest(e.target.value, e.target.selectionStart); }}
            onKeyDown={onKey}
            onClick={e => updateSuggest(text, (e.target as HTMLTextAreaElement).selectionStart)}
            onBlur={() => setSuggest(null)} />
        </div>
        <IconButton label={editing ? 'Save and resend' : 'Send'} icon="send" className="send-btn" onClick={() => void submit()} disabled={!text.trim()} />
      </div>
      <div className="composer-tools recipients">
        {command ? (
          <span className="to-chip command">Command: {command === 'wrap' ? 'wrap up' : 'stop all replies'}</span>
        ) : mentioned.length || editing ? (
          <span className="to-chip fixed" data-tip={mentioned.length ? 'Recipients come from your @mentions' : undefined}>
            <ToNames recipients={recipients} byId={byId} />
          </span>
        ) : (
          <MultiSelect label="Recipients" placement="top-start" options={recipientOptions}
            values={everyone ? ['__all', ...recipients] : recipients} onToggle={toggleRecipient}
            trigger={({ triggerProps }) => (
              <Chip className="to-chip" {...triggerProps} aria-label={`To: ${joinNames(recipientNames)}. Change recipients`}>
                <ToNames recipients={recipients} byId={byId} />
              </Chip>
            )}
            footer={close => (
              <>
                <span className="hint">{picked ? 'Chosen for this message' : 'Default recipients'}</span>
                <Button size="sm" disabled={!picked} onClick={() => { setPicked(null); close(); }}>Use default</Button>
              </>
            )} />
        )}
        <span className="to-sep" aria-hidden="true">·</span>
        <ModeMenu d={discussion} />
        <span className="spacer" />
        {onNewTopic && (
          <Button size="sm" className="composer-newtopic" onClick={onNewTopic} data-tip={`Close this chapter and start a new one; the lead agent proposes a title · ${keysOf('room.newTopic')}`}>
            New topic</Button>
        )}
        <Popover kind="dialog" label="Keyboard shortcuts" placement="top-end" width={400} trigger={({ triggerProps }) => (
          <IconButton label="Keyboard shortcuts and commands" icon="help" className="composer-help" {...triggerProps} tip="Shortcuts" />
        )}>
          {() => (
            <dl className="shortcuts">
              {SHORTCUTS.filter(k => k.group === 'Message box').map(k => <ShortcutRow key={k.id} k={k} />)}
              <dt><kbd>@</kbd></dt><dd>Mention an agent, including agents in other chats; a message that starts with mentions goes only to them</dd>
              <dt><code>/wrap</code></dt><dd>Summarise this chapter so far</dd>
              <dt><code>/stop</code></dt><dd>Stop all replies, including queued ones</dd>
              <dt className="shortcuts-head">Anywhere</dt><dd hidden />
              {SHORTCUTS.filter(k => k.group === 'Anywhere').map(k => <ShortcutRow key={k.id} k={k} />)}
              <dt /><dd><LinkButton size="sm" onClick={() => openSettings('shortcuts')}>All shortcuts</LinkButton></dd>
            </dl>
          )}
        </Popover>
      </div>
    </div>
  );
}

/** "To: Ada, Lin" — or, when the column is narrow (CSS container query), the count: "To: 2". */
function ToNames({ recipients, byId }: { recipients: string[]; byId: Map<string, Participant> }) {
  const list = recipients.map(id => byId.get(id)).filter((p): p is Participant => !!p);
  return (
    <>
      <span className="to-label">To</span>
      <span className="to-names">
        {list.map(p => <span key={p.id} className="to-name"><ParticipantDot color={p.color} />{p.name}</span>)}
      </span>
      <span className="to-count">{list.length}</span>
    </>
  );
}

function joinNames(names: string[]) {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
