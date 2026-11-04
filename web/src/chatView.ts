// The chat layouts' saved views (ui/ChatLayout.tsx), as pure rules: no DOM, no React (tested in test/outputs.test.ts).
// A layout id is a project's stage (`<project>.<stage>`, chatLayouts.ts); its view and the output's share are stored
// under `al.chat.<id>` in this browser.

export type ChatView = 'chat' | 'split' | 'output';
/** The output's share of the workspace in split view: the golden-ratio split by default (62:38), within 45–75%. */
export const CHAT_SPLIT = { defaultShare: 0.618, minShare: 0.45, maxShare: 0.75, splitAt: 1180 } as const;
export interface ChatPref { view: ChatView; share: number }
export const DEFAULT_CHAT_PREF: ChatPref = { view: 'chat', share: CHAT_SPLIT.defaultShare };

export const chatPrefKey = (id: string) => `al.chat.${id}`;
export const clampShare = (f: number) => Math.round(Math.min(CHAT_SPLIT.maxShare, Math.max(CHAT_SPLIT.minShare, f)) * 1000) / 1000;

/**
 * A layout's saved preference. Nothing saved for this project's stage: chat view; the key from before views were kept
 * per project (`al.chat.<stage>`) carries only its width over, never its view (that view leaked into every project).
 */
export function parseChatPref(id: string, getItem: (key: string) => string | null): ChatPref {
  const read = (k: string) => { try { return JSON.parse(getItem(k) ?? 'null') as Partial<ChatPref> | null; } catch { return null; } };
  const v = read(chatPrefKey(id));
  if (v) return { view: v.view === 'split' || v.view === 'output' ? v.view : 'chat', share: typeof v.share === 'number' ? clampShare(v.share) : CHAT_SPLIT.defaultShare };
  const dot = id.lastIndexOf('.');
  const old = dot > 0 ? read(chatPrefKey(id.slice(dot + 1))) : null;
  return old && typeof old.share === 'number' ? { ...DEFAULT_CHAT_PREF, share: clampShare(old.share) } : DEFAULT_CHAT_PREF;
}

/** The view as shown: a stage with no output yet shows chat view; split on a window under 1180px shows as full view. */
export function shownView(view: ChatView, wide: boolean, hasOutput: boolean): ChatView {
  if (!hasOutput) return 'chat';
  return view === 'split' && !wide ? 'output' : view;
}
