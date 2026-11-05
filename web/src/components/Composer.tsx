import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { Attachment, Discussion, Message, Participant } from '../types.ts';
import { CTO_PARTICIPANT_ID, CTO_PERSON, defaultTargets, fileSize, ownerRecipients, isCommand, withCto } from '../lib.ts';
import { attempt, loadSources, openSettings, openWork, sendMessage, setState, useStore } from '../store.ts';
import { api, uploadSource, UPLOAD_EXTENSIONS } from '../api.ts';
import { prepareUpload } from '../imageShrink.ts';
import { RoleMark, ParticipantDot, Button, ComboboxPopup, FileIcon, Icon, IconButton, Menu, MenuItem, MultiSelect, Popover, listKey, type ListOption, LinkButton, Chip, cx } from '../ui/index.ts';
import { sourceKind } from '../fileIcons.ts';
import { SHORTCUTS, is, keysOf } from '../shortcuts.ts';
import { ShortcutRow } from './Settings.tsx';
import { ModeMenu } from './ModeMenu.tsx';
import { ImageThumb, ImageViewer, type ViewedImage } from './ImageViewer.tsx';
import { isImageMime, pastedName } from '../uploads.ts';
import { useCatalogs } from '../catalogs.ts';
import { modelName, modelTakesImages } from '../modelNames.ts';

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

/** At most this many files on one message (server: MAX_ATTACHMENTS). */
const MAX_FILES = 10;

/**
 * A file attached in the box: uploading (its share sent), then ready with its source, which is sent with the message.
 * `created`: this upload added the source (not a re-upload of a file already in Sources), so removing the chip before
 * sending deletes it again.
 */
interface Draft {
  key: string; name: string; size: number; share: number; abort: AbortController;
  source?: Attachment; created?: boolean;
  /** An image (by its exact MIME type): `preview` is a blob: URL of the local file, shown until the source exists. */
  image?: boolean; preview?: string;
}

/** A recipient whose model can't take images (its catalog entry reports no image input, or none), with the model's name. */
interface Blind { name: string; model: string }

export function Composer({ people, guests = [], guestRoom, onNewTopic, top, discussion, defaultRoute, replyTo, onClearReply, editing, onClearEdit, onSent }: Props) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[] | null>(null);  // manual recipient override
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  /** A message the server refused before storing it (e.g. @CTO while Work mode is off), shown here with the text restored. */
  const [refused, setRefused] = useState<string | null>(null);
  const [files, setFiles] = useState<Draft[]>([]);
  /** Files that could not be attached (type, size, upload failure), named in one bar above the box. */
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<ViewedImage | null>(null);
  /** Pasted images are numbered within the box: "Pasted image 1.png", "Pasted image 2.png", … */
  const pasted = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const projectId = useStore(s => s.activeProjectId);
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
    setFiles(fs => { for (const f of fs) { f.abort.abort(); if (f.preview) URL.revokeObjectURL(f.preview); } return []; });
    setFileErrors([]);
    pasted.current = 0;
  }, [draftKey]);
  useEffect(() => { try { if (!editing) localStorage.setItem(draftKey, text); } catch { /* ignore */ } }, [text, draftKey, editing]);
  useEffect(() => { if (editing) { setText(editing.text); ta.current?.focus(); } }, [editing]);
  useEffect(() => { if (replyTo) ta.current?.focus(); }, [replyTo]);
  // A starter chip: a complete prompt is sent as it is, to the To: line's recipients (a draft in the box stays); a
  // template fills the box once, with the caret at its end.
  const prefill = useStore(s => s.composerPrefill);
  useEffect(() => {
    if (!prefill) return;
    setState({ composerPrefill: null });
    if (prefill.send) {
      onSent();
      void sendMessage(prefill.text, { targets: picked ?? undefined }).then(res => { if (res?.error) { setText(prefill.text); setRefused(res.error); } });
      return;
    }
    setText(prefill.text);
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

  // Attachments (docs/DESIGN.md → Message box → Attachments): each file is uploaded as a source of this chat (its group),
  // so it lands in the project's Sources; the message carries the source ids. Type and size are checked before upload, and
  // a large image is shrunk first (prepareUpload: uploads.ts shrinkPlan), so its chip shows the size that is sent.
  const attach = async (list: File[]) => {
    if (!projectId || !list.length || editing) return;
    const errors: string[] = [];
    const room = MAX_FILES - files.length;
    if (list.length > room) errors.push(`Attach at most ${MAX_FILES} files to one message.`);
    const accepted: { file: File; draft: Draft }[] = [];
    for (const original of list.slice(0, Math.max(0, room))) {
      const prepared = await prepareUpload(original);
      if ('error' in prepared) { errors.push(prepared.error); continue; }
      const file = prepared.file;
      const image = isImageMime(file.type);
      accepted.push({ file, draft: { key: crypto.randomUUID(), name: file.name, size: file.size, share: 0, abort: new AbortController(),
        image, preview: image ? URL.createObjectURL(file) : undefined } });
    }
    setFileErrors(errors);
    if (!accepted.length) return;
    setFiles(fs => [...fs, ...accepted.map(a => a.draft)]);
    const patch = (key: string, p: Partial<Draft>) => setFiles(fs => fs.map(f => f.key === key ? { ...f, ...p } : f));
    const drop = (key: string) => setFiles(fs => fs.filter(f => f.key !== key));
    for (const { file, draft } of accepted) {
      uploadSource(projectId, file, discussion.groupId, { onProgress: share => patch(draft.key, { share }), signal: draft.abort.signal })
        .then(({ source, duplicate }) => {
          if (draft.abort.signal.aborted) return;
          // A file already in Sources is attached as that source, which this chat's agents must be able to read.
          const problem = source.status !== 'ready' ? `${file.name}: ${source.error ?? 'it could not be read'}.`
            : source.groupId && source.groupId !== discussion.groupId ? `${file.name} is already in another chat's sources. Make it available to the whole project in the Library to attach it here.`
              : null;
          if (problem) { drop(draft.key); setFileErrors(e => [...e, problem]); return; }
          patch(draft.key, { share: 1, created: !duplicate,
            source: { sourceId: source.id, title: source.title, filename: source.filename, mime: source.mime, size: source.size, deleted: false } });
          void loadSources().catch(() => {});
        })
        .catch((e: Error) => { drop(draft.key); if (!draft.abort.signal.aborted) setFileErrors(x => [...x, e.message]); });
    }
  };
  const removeFile = (f: Draft) => {
    f.abort.abort();
    if (f.preview) URL.revokeObjectURL(f.preview);
    setFiles(fs => fs.filter(x => x.key !== f.key));
    if (f.source && f.created) void api.deleteSource(f.source.sourceId).then(() => loadSources()).catch(() => {});
    requestAnimationFrame(() => ta.current?.focus());
  };
  const uploading = files.some(f => !f.source);
  const ready = files.flatMap(f => f.source ? [f.source] : []);
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const list = [...e.clipboardData.files];
    if (!list.length) return;           // text pastes as text (a link stays a link)
    e.preventDefault();
    // A pasted image (a screenshot) has no name of its own: it becomes "Pasted image n" with its type's extension.
    void attach(list.map(f => {
      const name = isImageMime(f.type) ? pastedName(f.type, pasted.current + 1) : undefined;
      if (!name) return f;
      pasted.current++;
      return new File([f], name, { type: f.type, lastModified: f.lastModified });
    }));
  };
  const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');
  const dropProps = editing ? {} : {
    onDragEnter: (e: DragEvent<HTMLDivElement>) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true); } },
    onDragOver: (e: DragEvent<HTMLDivElement>) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } },
    onDragLeave: (e: DragEvent<HTMLDivElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); },
    onDrop: (e: DragEvent<HTMLDivElement>) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); void attach([...e.dataTransfer.files]); },
  };

  const canSend = !uploading && (!!text.trim() || (!editing && ready.length > 0));
  const submit = async () => {
    const value = text.trim();
    if (!canSend) return;
    if (editing) {
      const ok = await attempt(() => api.edit(editing.id, value, crypto.randomUUID()));
      if (ok !== undefined) { setText(''); onClearEdit(); onSent(); }
      return;
    }
    const targets = !mentioned.length && !command && picked ? picked : undefined;
    const attachments = ready;
    setText('');
    setFiles(fs => { for (const f of fs) if (f.preview) URL.revokeObjectURL(f.preview); return []; });
    setFileErrors([]);
    setPicked(null);
    setSuggest(null);
    try { localStorage.removeItem(draftKey); } catch { /* ignore */ }
    const reply = replyTo?.id ?? null;
    onClearReply();
    onSent();
    setRefused(null);
    const asksCto = mentioned.includes(CTO_PARTICIPANT_ID);
    const res = await sendMessage(value, { targets, replyToId: reply, inlineErrors: asksCto, attachments });
    if (res?.error) {
      setText(value); setRefused(res.error);
      setFiles(attachments.map(a => ({ key: a.sourceId, name: a.filename, size: a.size, share: 1, abort: new AbortController(), source: a, image: isImageMime(a.mime) })));
      requestAnimationFrame(() => ta.current?.focus());
    }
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

  // The recipients who can't see an attached image: their model's catalog entry doesn't report image input (the server's
  // rule, ImageSupport); named on the image chips. Until a provider's catalog has loaded, nothing is claimed for its agents.
  const catalogs = useCatalogs(people.map(p => p.provider));
  const blind: Blind[] = recipients.flatMap(id => {
    const p = byId.get(id);
    if (!p || p.id === CTO_PARTICIPANT_ID) return [];
    const cat = catalogs.get(p.provider);
    const model = discussion.overrides[p.id]?.model ?? p.model;
    return cat && modelTakesImages(cat, model) !== true ? [{ name: p.name, model: modelName(cat, model) }] : [];
  });

  const wrapping = discussion.status === 'wrapping';
  const recipientNames = recipients.map(id => byId.get(id)?.name).filter(Boolean) as string[];
  const placeholder = wrapping ? 'Writing the wrap-up. Your message is sent when it finishes.'
    : recipientNames.length ? `Message ${joinNames(recipientNames)}…` : 'Write a message…';

  return (
    <div className="composer">
      {top}
      {editing && (
        <div className="composer-bar">
          <Icon name="edit" size={14} /><span>Editing your message. Sending replaces it and stops its replies.{editing.attachments?.length ? ` Its ${editing.attachments.length === 1 ? 'attachment is' : `${editing.attachments.length} attachments are`} kept.` : ''}</span>
          <IconButton label="Cancel edit" icon="close" size="sm" onClick={() => { onClearEdit(); setText(''); }} />
        </div>
      )}
      {refused && (
        <div className="composer-bar is-error" role="alert">
          <Icon name="close" size={14} /><span>Not sent: {refused}</span>
          {!workMode && <LinkButton size="sm" onClick={() => openWork()}>Open Build</LinkButton>}
          <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setRefused(null)} />
        </div>
      )}
      {fileErrors.length > 0 && (
        <div className="composer-bar is-error" role="alert">
          <Icon name="close" size={14} />
          <span>Not attached: {fileErrors.join(' ')}</span>
          <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setFileErrors([])} />
        </div>
      )}
      {replyTo && !editing && (
        <div className="composer-bar">
          <Icon name="reply" size={14} />
          <span>Replying to <strong>{replyTo.authorKind === 'owner' ? 'yourself' : byId.get(replyTo.participantId ?? '')?.name ?? 'message'}</strong>: {replyTo.text.slice(0, 120)}</span>
          <IconButton label="Cancel reply" icon="close" size="sm" onClick={onClearReply} />
        </div>
      )}
      {/* The message box (Claude.ai's composer, docs/DESIGN.md → Message box): attached files as chips at the top, a
          two-line text area that grows to twelve lines, and the controls in a row inside the box at its bottom: + (attach),
          who it goes to and how replies work on the left; New topic, help and Send on the right. The row folds as the
          column narrows (help, then the mode's label, then the names become a count). Files can also be dropped on the
          box or pasted into it. */}
      {/* Idle (nothing typed or attached, not an edit): in a short window's full view it folds to one line (shell.css). */}
      <div className={cx('composer-box', dragging && 'is-dragging', !text && !files.length && !editing && 'is-idle')} {...dropProps}>
        {files.length > 0 && (
          <ul className="composer-files" aria-label="Attached files">
            {files.map(f => <FileChip key={f.key} f={f} blind={f.image ? blind : []} onRemove={() => removeFile(f)}
              onView={f.source ? () => setViewing({ sourceId: f.source!.sourceId, title: f.source!.title, filename: f.source!.filename, size: f.source!.size }) : undefined} />)}
          </ul>
        )}
        <div className="input-wrap" ref={inputWrap}>
          <ComboboxPopup id={mentionId} label="Mention suggestions" anchor={() => inputWrap.current} open={!!suggest} options={options}
            active={suggest?.index ?? -1} onHover={i => suggest && setSuggest({ ...suggest, index: i })} onPick={i => choose(options[i].value)} />
          <textarea ref={ta} value={text} rows={2} aria-label="Message"
            placeholder={placeholder}
            aria-autocomplete="list" aria-expanded={!!suggest && options.length > 0}
            aria-controls={suggest && options.length ? mentionId : undefined}
            aria-activedescendant={suggest && options.length && suggest.index >= 0 ? `${mentionId}-o${suggest.index}` : undefined}
            onChange={e => { setText(e.target.value); updateSuggest(e.target.value, e.target.selectionStart); }}
            onKeyDown={onKey} onPaste={onPaste}
            onClick={e => updateSuggest(text, (e.target as HTMLTextAreaElement).selectionStart)}
            onBlur={() => setSuggest(null)} />
        </div>
        <div className="composer-tools recipients">
          <Menu label="Add to the message" placement="top-start" width={260} trigger={({ triggerProps }) => (
            <IconButton label="Add files" icon="plus" {...triggerProps} disabled={!!editing}
              tip={editing ? 'An edit keeps the message’s attachments' : 'Add files'} />
          )}>
            {() => (
              <MenuItem leading={<Icon name="upload" size={16} />} onSelect={() => picker.current?.click()}
                description="PDF, Word, Markdown or text up to 50 MB; PNG, JPEG, GIF or WebP images (large ones are shrunk)">Upload files</MenuItem>
            )}
          </Menu>
          <input ref={picker} type="file" multiple hidden accept={UPLOAD_EXTENSIONS.join(',')} tabIndex={-1}
            onChange={e => { void attach([...(e.target.files ?? [])]); e.target.value = ''; }} />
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
                <dt><kbd>+</kbd></dt><dd>Attach files or images (or drop or paste them on the box, a screenshot too); they are added to the project's Sources</dd>
                <dt className="shortcuts-head">Anywhere</dt><dd hidden />
                {SHORTCUTS.filter(k => k.group === 'Anywhere').map(k => <ShortcutRow key={k.id} k={k} />)}
                <dt /><dd><LinkButton size="sm" onClick={() => openSettings('shortcuts')}>All shortcuts</LinkButton></dd>
              </dl>
            )}
          </Popover>
          <IconButton label={editing ? 'Save and resend' : 'Send'} icon="send" className="send-btn" onClick={() => void submit()} disabled={!canSend}
            tip={uploading ? 'Waiting for the files to upload' : undefined} />
        </div>
        {dragging && <div className="composer-drop" aria-hidden="true"><Icon name="upload" size={16} />Drop to attach. Files are added to this project's Sources.</div>}
      </div>
      {viewing && <ImageViewer image={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

/**
 * A file in the box: its type's icon (an image: its thumbnail, which opens the image), name and size; while uploading,
 * the share sent; × removes it. An image chip names the recipients whose model can't take images.
 */
function FileChip({ f, blind, onRemove, onView }: { f: Draft; blind: Blind[]; onRemove: () => void; onView?: () => void }) {
  const pct = Math.round(f.share * 100);
  const state = f.source ? fileSize(f.size) : f.share < 1 ? `Uploading · ${pct}%` : 'Reading the file…';
  const unseen = blind.length ? `${joinNames(blind.map(b => b.name))} can't see images` : null;
  const unseenTip = blind.map(b => `${b.name}'s model (${b.model}) doesn't take image input: ${b.name} is told an image is attached but can't see it.`).join(' ');
  return (
    <li className={cx('file-chip', f.image && 'is-image', !f.source && 'is-busy')}>
      {f.image
        ? (onView
          ? <LinkButton look="block" className="file-chip-thumb" onClick={onView} aria-label={`View ${f.name}`} data-tip="View the image">
            <ImageThumb sourceId={f.source?.sourceId} src={f.preview} /></LinkButton>
          : <span className="file-chip-thumb"><ImageThumb src={f.preview} /></span>)
        : <FileIcon kind={f.source ? sourceKind(f.source) : 'srcFile'} size={16} />}
      <span className="file-chip-text">
        <span className="file-chip-name" data-tip={f.name}>{f.name}</span>
        <span className="file-chip-meta">{state}{f.source && unseen && <span className="file-chip-note" data-tip={unseenTip}> · {unseen}</span>}</span>
      </span>
      <IconButton label={`Remove ${f.name}`} icon="close" size="sm" onClick={onRemove} />
      {/* ui-allow: dynamic geometry — the bar's width is the share uploaded (--share, 0–1). */}
      {!f.source && <span className="file-chip-bar" role="progressbar" aria-label={`Uploading ${f.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
        style={{ '--share': f.share } as CSSProperties} />}
    </li>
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
