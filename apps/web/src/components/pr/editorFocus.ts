import { useEffect, type RefObject } from 'react';

/** The comment editor that has (or is to get) the keyboard. The viewer may unmount and mount it again meanwhile. */
let wanted: { key: string; opened: boolean } | null = null;

/** Someone opened this editor: it gets the keyboard, and comes into view. `key` is unique over every task. */
export function openEditor(key: string): void {
  wanted = { key, opened: true };
}

export function closeEditor(key: string): void {
  if (wanted?.key === key) wanted = null;
}

/**
 * Gives an editor the keyboard when it was just opened, or when it is mounted again and nothing else has it. `reveal`
 * brings an opened one into view. The result goes on the textarea.
 */
export function useEditorFocus(key: string, ref: RefObject<HTMLTextAreaElement | null>, reveal: (el: HTMLElement) => void) {
  useEffect(() => {
    const el = ref.current;
    const turn = wanted?.key === key ? wanted : null;
    if (!turn || !el || (!turn.opened && document.activeElement !== document.body)) return;
    const frame = requestAnimationFrame(() => {
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
      if (turn.opened) reveal(el);
    });
    return () => cancelAnimationFrame(frame);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    onFocus: () => {
      wanted = { key, opened: false };
    },
    onBlur: () => closeEditor(key),
  };
}
